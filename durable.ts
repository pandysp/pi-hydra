/**
 * pi-hydra on Pi Durable (`pi-hydra/durable`).
 *
 * Heads check each answer of a conversation before it stands. When the main
 * assistant answers, a durable review task asks every head at once. A head's
 * request is the main assistant's own request, built again by pi-ai from the
 * conversation with the same model, options and provider session, plus the
 * answer and the head's instruction, so the provider reads almost all of it
 * from its cache. Findings send the main assistant back to work in the same
 * run, at most `maxRounds` times. Every review leaves a `pi-hydra.review`
 * entry in the conversation (`readReviews()`).
 *
 * A crash resumes the review where it stopped: the answer is not generated
 * again, and a head that already answered is not asked again.
 *
 * pi session 71e424e8-367a-426a-98f1-d137fa80fd84, 2026-12-08.
 */
import { readFileSync } from "node:fs";
import type { AssistantMessage, Model, Api } from "@earendil-works/pi-ai";
import { defineExtension, defineTask, GenerationTask, hook, hookTask, LiveDoc, ProviderDoc } from "@earendil-works/pi-durable";
import type { EntryId, EntryRecord, Extension, GenerationHooks, HookApi, TaskRuntime, YieldDecision } from "@earendil-works/pi-durable";
import { DeliveryLedger } from "./delivery.ts";
import { classifyJudgeResponse, JUDGE_ERROR_DESCRIPTIONS } from "./judge.ts";
import type { JudgeErrorKind } from "./judge.ts";
import {
	buildEnumeratedJudgeObservationEnvelope,
	buildEnumeratedJudgeObservationPrompt,
	envelopeRebuiltObservation,
	headActs,
	headInstructions,
	isAnthropicPayload,
	isFullInputTransport,
	isOpenAIResponsesPayload,
	markRebuiltObservation,
	parseHeadFile,
	requestPrefix,
	usesSplitObservationHandoff,
} from "./utils.ts";
import type { HeadDefinition } from "./utils.ts";

/** What steer does here; heads are told this instead of pi's behaviour. */
const DURABLE_DELIVERY_GUIDANCE =
	'Use "steer" when the main assistant needs the feedback: it reads it before its answer stands and keeps working.';

/**
 * Provider APIs whose requests heads can rebuild with the main assistant's cache, measured live
 * (docs/providers.md#pi-durable-and-flue-3). The Codex path below is built and was measured on
 * 2026-12-08, but Codex counts as supported only once its cache numbers are accepted; until then a
 * Codex conversation's checks fail as `unsupported-api`, with no uncached fallback.
 */
const SUPPORTED_APIS: readonly string[] = ["anthropic-messages"];

/** Whether heads can review a conversation whose model uses this provider API (`model.api`). */
export const supportsApi = (api: string): boolean => SUPPORTED_APIS.includes(api);

/** The kind of the entry each review writes. */
const REVIEW_ENTRY_KIND = "pi-hydra.review";

export interface HydraOptions {
	/** Paths of pi-hydra head files. Heads must be judges (`tools: []`). */
	heads: string[];
	/** Most rounds of feedback per run; later findings stay open (`unresolved`). Default 3. */
	maxRounds?: number;
	/** Which conversations heads review. Default: every conversation that selects the extension. */
	reviews?: (api: HookApi) => boolean;
}

export type HeadErrorKind = JudgeErrorKind | "unsupported-api" | "transport" | "exception";

/** One head's check of one answer. */
export type HeadRecord = {
	head: string;
	outcome: "findings" | "none" | "failed";
	findings: { action: string; reason: string; message: string }[];
	errorKind: HeadErrorKind | null;
	error: string | null;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number } | null;
	durationMs: number;
};

/** The data of a `pi-hydra.review` entry. */
export type Review = {
	version: 1;
	/** The entry of the answer the heads checked. */
	answer: number;
	/** Rounds of feedback this run had before this review. */
	round: number;
	/** The findings went back to the main assistant, which keeps working. */
	continued: boolean;
	/** There were findings, but the run had used up `maxRounds`: the answer stands with them open. */
	unresolved: boolean;
	/**
	 * Whether the heads' rebuilt requests start exactly like the request the
	 * main assistant sent: `mismatch` means something changed that request after
	 * pi-hydra saw it (another extension, usually), so the heads may not read it
	 * from the cache. `unknown` when the request was not seen.
	 */
	prefix: "match" | "mismatch" | "unknown";
	heads: HeadRecord[];
};

/** The reviews among these entries, oldest first if the entries are. */
export function readReviews(entries: readonly EntryRecord[]): Review[] {
	return entries.filter((entry) => entry.kind === REVIEW_ENTRY_KIND).map((entry) => entry.data as Review);
}

function loadHead(path: string): HeadDefinition {
	const parsed = parseHeadFile(readFileSync(path, "utf8"));
	if ("error" in parsed) throw new Error(`pi-hydra: invalid head file ${path}: ${parsed.error}`);
	if (headActs(parsed.head.tools)) {
		throw new Error(`pi-hydra: head ${parsed.head.name} (${path}) uses tools; heads here only judge (set \`tools: []\`).`);
	}
	return parsed.head;
}

function loadHeads(paths: string[]): HeadDefinition[] {
	if (paths.length === 0) throw new Error("pi-hydra: no heads given.");
	const heads = paths.map(loadHead);
	const names = heads.map((head) => head.name);
	const twice = names.find((name, index) => names.indexOf(name) !== index);
	if (twice !== undefined) throw new Error(`pi-hydra: two heads are named ${twice}.`);
	return heads;
}

/** Reads and validates head files the way `hydraExtension()` does; throws on a missing, invalid or tool-using head. Returns their names. */
export const checkHeads = (paths: string[]): string[] => loadHeads(paths).map((head) => head.name);

/** The main assistant's last request, as pi-hydra saw it: a hash of its comparable part and its length. */
type Fingerprint = { hash: string; count: number };

type ReviewInput = {
	heads: { name: string; prompt: string }[];
	maxRounds: number;
	fingerprint: Fingerprint | null;
};

/** A head's memoized check, with what its request showed about the prefix. */
type HeadMemo = { record: HeadRecord; prefix: Review["prefix"] };

const FINGERPRINT_MEMO = "pi-hydra.fingerprint";

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Runtime = TaskRuntime<ReviewInput, { phase: "check" }, YieldDecision, object>;
type Context = Parameters<GenerationHooks["onYield"]>[2];

/** The reviews of this run before the answer: from the run's first entry up to it. */
async function earlierReviews(runtime: Runtime, first: EntryId, answer: EntryId, context: Context): Promise<Review[]> {
	const entries: EntryRecord[] = [];
	let cursor: Parameters<Runtime["entries"]>[2];
	do {
		const page = await runtime.entries({ minEntryId: first, maxEntryId: answer, order: "ascending" }, 200, cursor, context);
		entries.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return readReviews(entries);
}

const failedRecord = (head: string, errorKind: HeadErrorKind, error: string): HeadRecord => ({
	head, outcome: "failed", findings: [], errorKind, error, usage: null, durationMs: 0,
});

const ReviewTask = defineTask<ReviewInput, { phase: "check" }, YieldDecision, object>({
	name: "pi-hydra.review",
	version: 1,
	initial: () => ({ phase: "check" }),
	phases: {
		check: async (task, runtime, context) => {
			const { heads, maxRounds, fingerprint } = task.input;
			const conversationId = runtime.conversationId;
			const run = (await runtime.snapshot(LiveDoc, conversationId, context))?.run;
			if (run?.yield === undefined) throw new Error("pi-hydra: the review ran without an answer waiting for it (pi.live run.yield)");
			if (run.first === undefined) throw new Error("pi-hydra: the run has no first entry (pi.live run.first), so its rounds cannot be counted");
			const answerId = run.yield.answer;
			const answer = (await runtime.entry(answerId, context))?.model?.[0];
			if (answer?.role !== "assistant") throw new Error(`pi-hydra: entry ${answerId} is not an answer`);

			const earlier = await earlierReviews(runtime, run.first, answerId, context);
			const round = earlier.filter((review) => review.continued).length;
			// What each head already sent in this run, so it does not repeat itself.
			const ledger = new DeliveryLedger();
			ledger.restore(earlier.filter((review) => review.continued).flatMap((review) =>
				review.heads.flatMap((record) => record.findings.map((finding) => ({ head: record.head, delivery: "steer" as const, message: finding.message, timestamp: 0 })))));

			const memos = await Promise.all(heads.map(async (head): Promise<HeadMemo> => {
				const key = `head.${head.name}`;
				const done = await runtime.memo<HeadMemo>(key, context);
				if (done !== undefined) return done;
				const checked = await checkHead(runtime, head, answerId, answer, fingerprint, ledger, context);
				return runtime.memo<HeadMemo>(key, checked, context);
			}));
			const records = memos.map((memo) => memo.record);
			const prefix = memos.some((memo) => memo.prefix === "mismatch") ? "mismatch"
				: memos.some((memo) => memo.prefix === "match") ? "match" : "unknown";

			// Deprecated print findings are kept in the record, but never sent.
			const steers = records.flatMap((record) => record.findings.filter((finding) => finding.action !== "print").map((finding) => ({ head: record.head, finding })));
			const unresolved = steers.length > 0 && round >= maxRounds;
			const continued = steers.length > 0 && !unresolved;
			const review: Review = { version: 1, answer: answerId, round, continued, unresolved, prefix, heads: records };

			for (const record of records) {
				if (record.outcome === "failed") runtime.report(new Error(`pi-hydra: head ${record.head} could not check answer ${answerId}: ${record.error}`));
			}
			if (prefix === "mismatch") runtime.report(new Error(`pi-hydra: the heads' requests for answer ${answerId} do not start like the main assistant's; something changed that request after pi-hydra saw it, so the heads may have missed the cache`));
			if (unresolved) runtime.report(new Error(`pi-hydra: answer ${answerId} stands with findings open after ${maxRounds} rounds of feedback`));

			const body = steers.map(({ head, finding }) => `[pi-hydra ${head}] ${finding.message}`).join("\n");
			await runtime.commit(async (tx) => {
				await tx.appendEntry(conversationId, { kind: REVIEW_ENTRY_KIND, data: review as never });
				const result: YieldDecision = continued ? { continue: `<pi-hydra>\n${body}\n</pi-hydra>` } : {};
				return { status: "terminal", outcome: { status: "completed", result } };
			}, context);
		},
	},
	abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Ask one head about the answer, with the main assistant's request rebuilt in front. */
async function checkHead(
	runtime: Runtime,
	head: { name: string; prompt: string },
	answerId: EntryId,
	answer: AssistantMessage,
	fingerprint: Fingerprint | null,
	ledger: DeliveryLedger,
	context: Context,
): Promise<HeadMemo> {
	const startedAt = runtime.now();
	const timed = (record: HeadRecord): HeadRecord => ({ ...record, durationMs: runtime.now() - startedAt });
	const model = runtime.models.getModel(answer.provider, answer.model) as Model<Api> | undefined;
	if (model === undefined) return { record: failedRecord(head.name, "exception", `model ${answer.provider}/${answer.model} is not available`), prefix: "unknown" };
	if (!supportsApi(model.api)) {
		return { record: failedRecord(head.name, "unsupported-api", `provider API ${model.api} is not supported here (supported: ${SUPPORTED_APIS.join(", ")}); heads would not read the main assistant's cache`), prefix: "unknown" };
	}
	const stream = runtime.settings.stream;
	// Codex routes its cache by provider session. A head can share the main
	// assistant's session only while the main assistant sends its full input on
	// every request (docs/providers.md#session-sharing). Without that, a head
	// would read nothing from the cache, so it does not run.
	if (model.api === "openai-codex-responses" && !isFullInputTransport(stream.transport ?? "auto")) {
		return { record: failedRecord(head.name, "transport", `Codex heads need the conversation's stream transport set to "websocket" or "sse"; it is "${stream.transport ?? "auto"}"`), prefix: "unknown" };
	}
	const sessionId = (await runtime.snapshot(ProviderDoc, runtime.conversationId, context))?.sessionId;
	if (sessionId === undefined) return { record: failedRecord(head.name, "exception", "the conversation has no provider session (pi.provider)"), prefix: "unknown" };

	const delivered = ledger.contextFor(head.name);
	const split = usesSplitObservationHandoff(model.api, model.provider);
	const prompt = split
		? headInstructions(head.prompt)
		: buildEnumeratedJudgeObservationPrompt(head.name, head.prompt, delivered, DURABLE_DELIVERY_GUIDANCE);
	const envelope = split ? buildEnumeratedJudgeObservationEnvelope(head.name, delivered, DURABLE_DELIVERY_GUIDANCE) : undefined;
	// The conversation through the answer: what the main assistant's request held, plus the answer.
	const view = await runtime.context(runtime.conversationId, context, { at: answerId });
	const level = answer.thinkingLevel;
	let prefix: Review["prefix"] = "unknown";
	try {
		const response = await runtime.models.completeSimple(
			model,
			{ messages: [...view.messages, { role: "user", content: [{ type: "text", text: prompt }], timestamp: runtime.now() }] },
			{
				...stream,
				signal: runtime.signal,
				// The main assistant's session, so the request is the same (Anthropic's thread beta, Codex's
				// cache routing), but as a replay: pi-ai neither continues nor replaces the session's
				// Anthropic message thread, which the main assistant's next request continues. As a thread
				// continuation the head would send only its instruction, and its cache mark on the answer
				// would be cut off. (Codex keeps no such state on the full-input transports required above.)
				sessionId,
				disableContinuation: true,
				...(level === undefined || level === "off" ? {} : { reasoning: level }),
				onPayload: async (payload: unknown) => {
					if (fingerprint !== null) {
						const seen = requestPrefix(payload, fingerprint.count);
						prefix = seen !== null && (await sha256(seen.key)) === fingerprint.hash ? "match" : "mismatch";
					}
					if (model.api === "anthropic-messages" && isAnthropicPayload(payload)) return markRebuiltObservation(payload);
					if (model.api === "openai-codex-responses" && isOpenAIResponsesPayload(payload)) return envelopeRebuiltObservation(payload, envelope!);
					throw new Error(`pi-ai built an unexpected ${model.api} request for the head`);
				},
			},
		);
		const usage = { input: response.usage.input, output: response.usage.output, cacheRead: response.usage.cacheRead, cacheWrite: response.usage.cacheWrite, cost: response.usage.cost.total };
		const judged = classifyJudgeResponse(response);
		if (judged.errorKind) {
			return { record: timed({ ...failedRecord(head.name, judged.errorKind, judged.parseError ?? response.errorMessage ?? JUDGE_ERROR_DESCRIPTIONS[judged.errorKind]), usage }), prefix };
		}
		const findings = (judged.decisions ?? [])
			.filter((decision) => decision.action !== "noop" && decision.message)
			.map(({ action, reason, message }) => ({ action, reason, message }));
		return { record: timed({ head: head.name, outcome: findings.length ? "findings" : "none", findings, errorKind: null, error: null, usage, durationMs: 0 }), prefix };
	} catch (error) {
		// An abort is not the head's failure: the review is being stopped.
		if (runtime.signal.aborted) throw error;
		return { record: timed(failedRecord(head.name, "exception", error instanceof Error ? error.message : String(error))), prefix };
	}
}

/**
 * The Pi Durable extension. Select it in the conversations whose answers heads
 * should check, or narrow them with `reviews`.
 */
export function hydraExtension(options: HydraOptions): Extension {
	const heads = loadHeads(options.heads).map(({ name, prompt }) => ({ name, prompt }));
	const maxRounds = options.maxRounds ?? 3;
	if (!Number.isInteger(maxRounds) || maxRounds < 0) throw new Error(`pi-hydra: maxRounds must be a whole number of rounds, not ${maxRounds}.`);
	const reviews = options.reviews ?? (() => true);
	return defineExtension({
		name: "pi-hydra",
		tasks: [ReviewTask],
		hooks: [
			hook(GenerationTask, {
				// Remember what the request looked like as it left: one generation task sends one request.
				beforeProviderRequest: async (request, api, context) => {
					if (!reviews(api) || !supportsApi(request.model.api)) return undefined;
					const prefix = requestPrefix(request.payload);
					if (prefix !== null) await api.memo<Fingerprint>(FINGERPRINT_MEMO, { hash: await sha256(prefix.key), count: prefix.count }, context);
					return undefined;
				},
				onYield: async (_answer, api, context) => {
					if (!reviews(api)) return undefined;
					const fingerprint = (await api.memo<Fingerprint>(FINGERPRINT_MEMO, context)) ?? null;
					return { kind: "tasks", tasks: [hookTask(ReviewTask, { heads, maxRounds, fingerprint })] };
				},
			}),
		],
	});
}
