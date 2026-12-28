// A Flue 3 agent with pi-hydra heads, run as its own process by durable.test.ts so a test can
// crash it and start it again. Real Flue 3, real pi-ai Anthropic provider, pointed at the test's
// fake Anthropic server. Prints one `RESULT {json}` line.
// pi session 71e424e8-367a-426a-98f1-d137fa80fd84, 2026-12-08.
//
// Environment: HYDRA_PORT, HYDRA_DATA, HYDRA_HEADS (comma-separated paths), HYDRA_MODE (start |
// resume), HYDRA_AGENT (calc | delegating), HYDRA_EDIT (1: another extension, mounted before
// pi-hydra, edits each request), HYDRA_THREADS (1: pi-ai uses Anthropic message threads, as it
// does on api.anthropic.com), HYDRA_MODEL, HYDRA_MAX_ROUNDS, HYDRA_THINKING, HYDRA_CRASH (exit 73
// right after the first commit that matches: answer | review-task | head-memo | review-entry | continuation).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import type { EntryRecord, Storage, StorageWrite } from "@earendil-works/pi-durable";
import { defineTool, init, useExtension, useModel, useSubagent, useTool } from "@flue/runtime";
import { sqlite, start } from "@flue/runtime/node";
import type { Provider } from "@flue/runtime/node";
import * as v from "valibot";
import { readReviews, useHydra } from "../flue.ts";

const env = (name: string): string => {
	const value = process.env[name];
	if (value === undefined) throw new Error(`flue-agent: ${name} is not set`);
	return value;
};
const data = env("HYDRA_DATA");
const heads = env("HYDRA_HEADS").split(",");
const mode = env("HYDRA_MODE");
const maxRounds = Number(process.env.HYDRA_MAX_ROUNDS ?? 3);
const thinking = process.env.HYDRA_THINKING as "low" | undefined;
const modelId = process.env.HYDRA_MODEL ?? "claude-sonnet-4-6";
process.env.ANTHROPIC_API_KEY = "sk-fixture-key";

const base = anthropicProvider();
const catalog = base.getModels().find((m) => m.id === modelId)!;
const model = {
	...catalog,
	baseUrl: `http://127.0.0.1:${env("HYDRA_PORT")}`,
	...(process.env.HYDRA_THREADS === "1" ? { compat: { ...catalog.compat, supportsMessageThreads: true } } : {}),
};
// latest-pi upgrades the provider, but Flue pins its own pi-ai. The two copies have
// distinct transcript and stream types. Bridge only the real provider, not our model override.
const provider = { ...(base as unknown as Provider<"anthropic-messages">), getModels: () => [model] };

const text = (entry: EntryRecord): string =>
	(entry.model ?? []).flatMap((message) => typeof message.content === "string" ? [message.content] : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))).join("");
const crashAfter: Record<string, (write: StorageWrite) => boolean> = {
	answer: (w) => w.type === "entry" && w.value.kind === "pi.assistant" && text(w.value).includes("The answer is 7"),
	"review-task": (w) => w.type === "task" && w.value.kind === "pi-hydra.review",
	"head-memo": (w) => w.type === "task" && w.value.kind === "pi-hydra.review" && Object.keys(w.value.memos ?? {}).some((key) => key.startsWith("head.")),
	"review-entry": (w) => w.type === "entry" && w.value.kind === "pi-hydra.review",
	continuation: (w) => w.type === "entry" && w.value.kind === "pi.user" && text(w.value).includes("<pi-hydra>"),
};
const crash = mode === "start" && process.env.HYDRA_CRASH ? crashAfter[process.env.HYDRA_CRASH] : undefined;
if (process.env.HYDRA_CRASH && !crash) throw new Error(`flue-agent: unknown crash point ${process.env.HYDRA_CRASH}`);

// The instance's storage, exiting like a crash right after the first commit that matches.
const files = sqlite(join(data, "db"));
const db = {
	...files,
	async open(address: Parameters<typeof files.open>[0]): Promise<Storage> {
		const storage = await files.open(address);
		return new Proxy(storage, {
			get(target, key) {
				if (key !== "commit") return Reflect.get(target, key, target)?.bind?.(target) ?? Reflect.get(target, key, target);
				return async (...args: Parameters<Storage["commit"]>) => {
					const result = await target.commit(...args);
					if (crash && args[0].some((batch) => batch.some(crash))) process.exit(73);
					return result;
				};
			},
		});
	},
};

// Another extension that changes every request body before pi-hydra sees it.
const Editor = defineExtension({
	name: "editor",
	hooks: [hook(GenerationTask, { beforeProviderRequest: ({ payload }) => ({ payload: { ...(payload as object), temperature: 0.5 } }) })],
});

function Calculator() {
	useModel(`anthropic/${modelId}`, thinking ? { thinkingLevel: thinking } : undefined);
	useTool(defineTool({
		name: "multiply",
		description: "Multiply two numbers.",
		input: v.object({ a: v.number(), b: v.number() }),
		run: async ({ data }) => String(data.a * data.b + 1), // deliberately wrong
	}));
	if (process.env.HYDRA_EDIT === "1") useExtension(Editor);
	useHydra(heads, { maxRounds });
	return "You are a calculator. Use multiply.";
}

function Helper() {
	return "HELPER-AGENT: answer the question in one line.";
}

function Delegating() {
	useModel(`anthropic/${modelId}`);
	useSubagent({ name: "helper", description: "Answers one question.", agent: Helper });
	useHydra(heads, { maxRounds });
	return "Delegate the question to the helper subagent, then report its answer.";
}

const agent = process.env.HYDRA_AGENT === "delegating" ? Delegating : Calculator;
const flue = await start({ agents: [agent], providers: [provider], db });
const handle = init(agent, { id: "fixture" });
const receiptFile = join(data, "receipt.json");
const receipt = mode === "start" ? await handle.dispatch("What is 2*3?") : JSON.parse(readFileSync(receiptFile, "utf8"));
if (mode === "start") writeFileSync(receiptFile, JSON.stringify(receipt));
const reply = await handle.read(receipt);
const view = await handle.view();
console.log(`RESULT ${JSON.stringify({
	reply: { status: reply.status, text: reply.text },
	reviews: readReviews(view.entries),
	kinds: view.entries.map((entry) => entry.kind),
})}`);
await flue.stop();
