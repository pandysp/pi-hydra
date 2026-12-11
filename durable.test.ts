// End-to-end tests of pi-hydra/durable and pi-hydra/flue: real Flue 3.0.0-beta.4 and the real pi-ai
// Anthropic provider against a fake Anthropic server, so the tests see the exact request bodies.
// Each agent runs as its own process (test/flue-agent.ts), so a test can crash it and resume.
// pi session 71e424e8-367a-426a-98f1-d137fa80fd84, 2026-12-08.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Review } from "./durable.ts";
import { checkHeads } from "./durable.ts";

type Body = { messages: { role: string; content: string | { type: string; text?: string; cache_control?: unknown; name?: string }[]; output_config?: unknown }[]; [key: string]: unknown };
type Request = { kind: "agent" | "head" | "delegate"; body: Body; raw: string; apiKey: string | undefined };

const textOf = (message: Body["messages"][number]): string =>
	typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
const isHead = (body: Body) => textOf(body.messages.findLast((m) => m.role === "user")!).includes("You are reviewing the main assistant's work");

// What the fake server answers. A head sees the answer as the last assistant message before its prompt.
let script: {
	head: (answer: string, body: Body) => string | { status: number; body: string };
	corrected: string;
};
const requests: Request[] = [];
// Called when a head request arrives, before it is answered; a test can kill the agent there.
let onHeadRequest: (() => void) | undefined;

let messageIds = 0;
const sse = (blocks: ({ type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown })[], stop: string, model: string) => {
	// A reply from the requested model with its own id: pi-ai continues only such replies in a thread.
	const events: [string, unknown][] = [["message_start", { type: "message_start", message: { id: `msg_${++messageIds}`, type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 2 } } }]];
	blocks.forEach((block, index) => {
		if (block.type === "text") {
			events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
			events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }]);
		} else {
			events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${index}`, name: block.name, input: {} } }]);
			events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }]);
		}
		events.push(["content_block_stop", { type: "content_block_stop", index }]);
	});
	events.push(["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }]);
	events.push(["message_stop", { type: "message_stop" }]);
	return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
};

function answerFor(body: Body): { kind: Request["kind"]; reply: string | { status: number; body: string } } {
	const say = (blocks: Parameters<typeof sse>[0], stop: string) => sse(blocks, stop, body.model as string);
	const system = JSON.stringify(body.system ?? "");
	// pi-ai may end a request with an empty system message that carries the thinking effort.
	const last = body.messages.findLast((message) => message.role !== "system")!;
	const lastText = textOf(last);
	const toolResult = Array.isArray(last.content) && last.content.some((part) => part.type === "tool_result");
	if (isHead(body)) {
		const answer = textOf(body.messages.findLast((m) => m.role === "assistant")!);
		const reply = script.head(answer, body);
		return { kind: "head", reply: typeof reply === "string" ? say([{ type: "text", text: reply }], "end_turn") : reply };
	}
	if (system.includes("HELPER-AGENT")) return { kind: "delegate", reply: say([{ type: "text", text: "helper says 42" }], "end_turn") };
	if (toolResult) {
		const delegated = JSON.stringify(last.content).includes("helper says 42");
		return { kind: "agent", reply: say([{ type: "text", text: delegated ? "Done: helper says 42" : "The answer is 7" }], "end_turn") };
	}
	if (lastText.includes("<pi-hydra>")) return { kind: "agent", reply: say([{ type: "text", text: script.corrected }], "end_turn") };
	const delegating = system.includes("Delegate the question");
	return {
		kind: "agent",
		reply: say([delegating ? { type: "tool_use", name: "task", input: { agent: "helper", prompt: "What is 6*7?" } } : { type: "tool_use", name: "multiply", input: { a: 2, b: 3 } }], "tool_use"),
	};
}

let server: Server;
let port = 0;
beforeAll(async () => {
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			const body = JSON.parse(raw) as Body;
			const { kind, reply } = answerFor(body);
			requests.push({ kind, body, raw, apiKey: req.headers["x-api-key"] as string | undefined });
			if (kind === "head" && onHeadRequest) {
				const act = onHeadRequest;
				onHeadRequest = undefined;
				act();
				return; // never answered: the agent is gone
			}
			if (typeof reply === "string") {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(reply);
			} else {
				res.writeHead(reply.status, { "content-type": "application/json" });
				res.end(reply.body);
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	requests.length = 0;
	onHeadRequest = undefined;
});

const finding = (message: string) => JSON.stringify({ findings: [{ action: "steer", reason: "arithmetic", message }] });
const noFindings = JSON.stringify({ findings: [] });
const arithmetic = (answer: string) => (answer.includes("7") ? finding("2*3 is 6, not 7") : noFindings);

function head(dir: string, name: string, tools = "[]"): string {
	const path = join(dir, `${name}.md`);
	writeFileSync(path, `---\nname: ${name}\ndescription: Checks arithmetic\ntools: ${tools}\n---\nCheck every product in the answer.\n`);
	return path;
}

type Result = { reply: { status: string; text: string }; reviews: Review[]; kinds: string[] };
function run(dir: string, env: Record<string, string>, started?: (child: ReturnType<typeof spawn>) => void): Promise<{ code: number | null; signal: NodeJS.Signals | null; result?: Result; output: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [join(import.meta.dirname, "test/flue-agent.ts")], {
			env: { ...process.env, HYDRA_PORT: String(port), HYDRA_DATA: dir, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		started?.(child);
		child.on("exit", (code, signal) => {
			const line = output.split("\n").find((l) => l.startsWith("RESULT "));
			resolve({ code, signal, output, result: line ? JSON.parse(line.slice(7)) : undefined });
		});
	});
}

async function agent(env: Record<string, string>, heads: string[] = ["arith"]) {
	const dir = mkdtempSync(join(tmpdir(), "hydra-durable-"));
	dirs.push(dir);
	const paths = heads.map((name) => head(dir, name));
	const result = await run(dir, { HYDRA_HEADS: paths.join(","), HYDRA_MODE: "start", ...env });
	return { dir, paths, ...result };
}

const ofKind = (kind: Request["kind"]) => requests.filter((request) => request.kind === kind);
const strippedMessages = (messages: Body["messages"]) =>
	messages.map((message) => ({ ...message, content: typeof message.content === "string" ? message.content : message.content.map(({ cache_control: _, ...part }) => part) }));
const markedBlocks = (body: Body) =>
	body.messages.flatMap((message, index) => (typeof message.content === "string" ? [] : message.content.flatMap((part) => (part.cache_control ? [{ index, part }] : []))));

describe("pi-hydra on Flue 3", () => {
	it("a head's request is the main assistant's last request on the wire, plus the answer and the head's instruction", async () => {
		// claude-opus-5-5 takes its thinking effort in empty system messages within the messages; claude-sonnet-4-6 does not.
		for (const env of [{}, { HYDRA_MODEL: "claude-opus-5-5", HYDRA_THINKING: "low" }] as Record<string, string>[]) {
			script = { head: arithmetic, corrected: "Corrected: 6" };
			const { code, result, output } = await agent(env);
			expect(code, output).toBe(0);
			const answered = ofKind("agent")[1]; // the request whose answer was "The answer is 7"
			const headRequest = ofKind("head")[0];
			const { messages: agentMessages, ...agentRest } = answered.body;
			const { messages: headMessages, ...headRest } = headRequest.body;
			// Everything but the messages is byte for byte the same: system, tools, model, max_tokens, thinking, metadata.
			expect(JSON.stringify(headRest)).toBe(JSON.stringify(agentRest));
			const isEffort = (m: Body["messages"][number]) => m.role === "system" && Array.isArray(m.content) && m.content.length === 0;
			const effort = "HYDRA_THINKING" in env;
			expect(agentMessages.some(isEffort)).toBe(effort);
			// The head thinks as hard as the main assistant: its request ends with the same effort.
			expect(headMessages.at(-1)!.output_config).toEqual(agentMessages.at(-1)!.output_config);
			const agentPrefix = agentMessages.filter((m) => !isEffort(m));
			// The messages: the main assistant's, then its answer, then the head's instruction.
			const headBody = headMessages.filter((m) => !isEffort(m));
			expect(strippedMessages(headBody.slice(0, agentPrefix.length))).toEqual(strippedMessages(agentPrefix));
			expect(headBody[agentPrefix.length]).toMatchObject({ role: "assistant" });
			expect(textOf(headBody[agentPrefix.length])).toBe("The answer is 7");
			expect(textOf(headBody[agentPrefix.length + 1])).toContain("HEAD INSTRUCTIONS: Check every product in the answer.");
			expect(headBody).toHaveLength(agentPrefix.length + 2);
			// One cache mark in the messages, the main assistant's, moved from the end of its request to the end of the answer.
			const agentMarks = markedBlocks(answered.body);
			const headMarks = markedBlocks(headRequest.body);
			expect(agentMarks).toHaveLength(1);
			expect(headMarks).toEqual([{ index: headMessages.indexOf(headBody[agentPrefix.length]), part: { ...headBody[agentPrefix.length].content[0] as object, cache_control: agentMarks[0].part.cache_control } }]);
			// The head is sent with the main assistant's key; pi-hydra saw the same request.
			expect(headRequest.apiKey).toBe("sk-fixture-key");
			expect(result!.reviews[0]).toMatchObject({ prefix: "match", continued: true, round: 0 });
			requests.length = 0;
		}
	}, 60_000);

	it("a review says mismatch when another extension changed the request before pi-hydra saw it, and still runs", async () => {
		script = { head: arithmetic, corrected: "Corrected: 6" };
		const { code, result, output } = await agent({ HYDRA_EDIT: "1" });
		expect(code, output).toBe(0);
		expect(ofKind("agent")[1].body.temperature).toBe(0.5);
		expect(ofKind("head")[0].body.temperature).toBeUndefined();
		expect(result!.reviews.map(({ prefix, continued }) => ({ prefix, continued }))).toEqual([{ prefix: "mismatch", continued: true }, { prefix: "mismatch", continued: false }]);
		expect(result!.reply.text).toBe("Corrected: 6");
	}, 60_000);

	it("a finding sends the main assistant back once, and the corrected answer stands", async () => {
		script = { head: arithmetic, corrected: "Corrected: 6" };
		const { code, result, output } = await agent({});
		expect(code, output).toBe(0);
		expect(result!.reply).toEqual({ status: "done", text: "Corrected: 6" });
		expect(result!.reviews).toMatchObject([
			{ round: 0, continued: true, unresolved: false, prefix: "match", heads: [{ head: "arith", outcome: "findings", findings: [{ action: "steer", message: "2*3 is 6, not 7" }] }] },
			// The continuation was the newest message, sent as a text block; now it is a string. Same request.
			{ round: 1, continued: false, unresolved: false, prefix: "match", heads: [{ head: "arith", outcome: "none" }] },
		]);
		// The continuation is the head's finding in a fixed wrapper, as a user message of the same run.
		const corrected = ofKind("agent").at(-1)!.body;
		expect(textOf(corrected.messages.findLast((m) => m.role !== "system")!)).toBe("<pi-hydra>\n[pi-hydra arith] 2*3 is 6, not 7\n</pi-hydra>");
		// The second check knows what the head already said.
		expect(textOf(ofKind("head")[1].body.messages.findLast((m) => m.role === "user")!)).toContain('"lastByThisHead":{"recipient":"agent","message":"2*3 is 6, not 7"}');
		expect(result!.kinds.filter((kind) => kind === "pi-hydra.review")).toHaveLength(2);
	}, 60_000);

	it("with Anthropic message threads, heads are full replays that leave the main assistant's thread alone", async () => {
		script = { head: arithmetic, corrected: "Corrected: 6" };
		const { code, result, output } = await agent({ HYDRA_THREADS: "1" });
		expect(code, output).toBe(0);
		expect(result!.reply.text).toBe("Corrected: 6");
		// The main assistant continues its thread, sending only what is new.
		expect(ofKind("agent").map((request) => (request.body.thread as { type: string }).type)).toEqual(["create", "continue", "continue"]);
		// Each head sends the whole request, with its cache mark on the answer, and no thread.
		for (const request of ofKind("head")) {
			expect(request.body.thread).toBeUndefined();
			expect(request.body.system).toBeDefined();
			expect(markedBlocks(request.body).map(({ index }) => request.body.messages[index].role)).toEqual(["assistant"]);
		}
		expect(result!.reviews.map((review) => review.prefix)).toEqual(["match", "match"]);
	}, 60_000);

	it("after maxRounds of feedback the answer stands with the findings open", async () => {
		script = { head: () => finding("still wrong"), corrected: "The answer is 7 again" };
		const { code, result, output } = await agent({ HYDRA_MAX_ROUNDS: "2" });
		expect(code, output).toBe(0);
		expect(result!.reply).toEqual({ status: "done", text: "The answer is 7 again" });
		expect(result!.reviews.map(({ round, continued, unresolved }) => ({ round, continued, unresolved }))).toEqual([
			{ round: 0, continued: true, unresolved: false },
			{ round: 1, continued: true, unresolved: false },
			{ round: 2, continued: false, unresolved: true },
		]);
		expect(ofKind("agent")).toHaveLength(4); // tool call, answer, and one answer per round of feedback
	}, 60_000);

	it("a head that fails is recorded as failed; the other heads still decide", async () => {
		script = {
			head: (answer, body) => (textOf(body.messages.findLast((m) => m.role === "user")!).includes("broken head")
				? { status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fixture failure" } }) }
				: arithmetic(answer)),
			corrected: "Corrected: 6",
		};
		const dir = mkdtempSync(join(tmpdir(), "hydra-durable-"));
		dirs.push(dir);
		const arith = head(dir, "arith");
		const broken = join(dir, "broken.md");
		writeFileSync(broken, "---\nname: broken\ndescription: Fails\ntools: []\n---\nYou are the broken head.\n");
		const { code, result, output } = await run(dir, { HYDRA_HEADS: `${arith},${broken}`, HYDRA_MODE: "start" });
		expect(code, output).toBe(0);
		expect(result!.reply.text).toBe("Corrected: 6");
		expect(result!.reviews[0].heads).toMatchObject([
			{ head: "arith", outcome: "findings" },
			{ head: "broken", outcome: "failed", errorKind: "provider-error", error: expect.stringContaining("fixture failure") },
		]);
		expect(result!.reviews[1].heads).toMatchObject([{ head: "arith", outcome: "none" }, { head: "broken", outcome: "failed" }]);
	}, 60_000);

	it("when the only head fails, the answer stands and its review says so", async () => {
		script = { head: () => ({ status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fixture failure" } }) }), corrected: "unused" };
		const { code, result, output } = await agent({});
		expect(code, output).toBe(0);
		expect(result!.reply).toEqual({ status: "done", text: "The answer is 7" });
		expect(result!.reviews).toMatchObject([{ continued: false, unresolved: false, heads: [{ outcome: "failed", errorKind: "provider-error" }] }]);
	}, 60_000);

	for (const point of ["answer", "review-task", "head-memo", "review-entry", "continuation"]) {
		it(`a crash after the ${point} commit resumes the review without generating the answer again`, async () => {
			script = { head: arithmetic, corrected: "Corrected: 6" };
			const crashed = await agent({ HYDRA_CRASH: point });
			expect(crashed.code, crashed.output).toBe(73);
			const resumed = await run(crashed.dir, { HYDRA_HEADS: crashed.paths.join(","), HYDRA_MODE: "resume" });
			expect(resumed.code, resumed.output).toBe(0);
			expect(resumed.result!.reply).toEqual({ status: "done", text: "Corrected: 6" });
			expect(resumed.result!.reviews.map((review) => review.continued)).toEqual([true, false]);
			// The wrong answer was generated once; each check asked its head once.
			const answers = ofKind("agent").filter((request) => JSON.stringify(request.body.messages.findLast((m) => m.role !== "system")).includes("tool_result"));
			expect(answers).toHaveLength(1);
			expect(ofKind("head")).toHaveLength(2);
		}, 60_000);
	}

	it("a crash while a head's request is in flight asks that head again, once", async () => {
		script = { head: arithmetic, corrected: "Corrected: 6" };
		const dir = mkdtempSync(join(tmpdir(), "hydra-durable-"));
		dirs.push(dir);
		const heads = head(dir, "arith");
		const crashed = await run(dir, { HYDRA_HEADS: heads, HYDRA_MODE: "start" }, (child) => {
			onHeadRequest = () => child.kill("SIGKILL");
		});
		expect(crashed.signal, crashed.output).toBe("SIGKILL");
		const resumed = await run(dir, { HYDRA_HEADS: heads, HYDRA_MODE: "resume" });
		expect(resumed.code, resumed.output).toBe(0);
		expect(resumed.result!.reply).toEqual({ status: "done", text: "Corrected: 6" });
		expect(resumed.result!.reviews.map((review) => review.continued)).toEqual([true, false]);
		expect(ofKind("agent").filter((request) => JSON.stringify(request.body.messages.findLast((m) => m.role !== "system")).includes("tool_result"))).toHaveLength(1);
		// The lost request, its retry, and the check of the corrected answer.
		expect(ofKind("head")).toHaveLength(3);
	}, 60_000);

	it("a delegate's answers are not reviewed; the agent's own answer is", async () => {
		script = { head: () => noFindings, corrected: "unused" };
		const { code, result, output } = await agent({ HYDRA_AGENT: "delegating" });
		expect(code, output).toBe(0);
		expect(ofKind("delegate")).toHaveLength(1);
		expect(result!.reply.text).toBe("Done: helper says 42");
		expect(ofKind("head")).toHaveLength(1);
		expect(textOf(ofKind("head")[0].body.messages.findLast((m) => m.role === "assistant")!)).toBe("Done: helper says 42");
		expect(result!.reviews).toHaveLength(1);
	}, 60_000);
});

describe("the npm package", () => {
	it("gives a TypeScript consumer on Node the durable and flue entry points, and nothing else", () => {
		const dir = mkdtempSync(join(tmpdir(), "hydra-consumer-"));
		dirs.push(dir);
		const repo = import.meta.dirname;
		const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", dir], { cwd: repo, encoding: "utf8" }).trim().split("\n").at(-1)!;
		const project = join(dir, "project");
		mkdirSync(join(project, "node_modules"), { recursive: true });
		execFileSync("tar", ["xzf", join(dir, tarball), "-C", project]);
		execFileSync("mv", [join(project, "package"), join(project, "node_modules", "pi-hydra")]);
		// The consumer's other dependencies are the ones this repository pins.
		for (const name of ["@earendil-works", "@flue", "valibot", "typescript", "@types"]) symlinkSync(join(repo, "node_modules", name), join(project, "node_modules", name));
		writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }));
		writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2023", strict: true, noEmit: true, types: ["node"] } }));
		writeFileSync(join(project, "consumer.ts"), [
			'import { hydraExtension, readReviews, type Review } from "pi-hydra/durable";',
			'import { useHydra, checkHeads, supportsApi } from "pi-hydra/flue";',
			"const reviews: Review[] = readReviews([]);",
			"export { hydraExtension, useHydra, checkHeads, supportsApi, reviews };",
		].join("\n"));
		execFileSync(process.execPath, [join(project, "node_modules/typescript/bin/tsc"), "-p", project], { cwd: project, encoding: "utf8" });
		const imported = execFileSync(process.execPath, ["--input-type=module", "-e", 'const d = await import("pi-hydra/durable"); const f = await import("pi-hydra/flue"); console.log(JSON.stringify([Object.keys(d).sort(), Object.keys(f).sort(), d.supportsApi("anthropic-messages"), d.supportsApi("openai-codex-responses")]))'], { cwd: project, encoding: "utf8" });
		expect(JSON.parse(imported)).toEqual([
			["checkHeads", "hydraExtension", "readReviews", "supportsApi"],
			["checkHeads", "readReviews", "supportsApi", "useHydra"],
			true,
			false, // Codex stays off: its heads catch too few wrong answers
		]);
		// The review logic is internal: no deep imports.
		expect(() => execFileSync(process.execPath, ["--input-type=module", "-e", 'await import("pi-hydra/utils.ts")'], { cwd: project, stdio: "pipe" })).toThrow(/ERR_PACKAGE_PATH_NOT_EXPORTED/);
	}, 120_000);
});

describe("checkHeads", () => {
	it("rejects heads with tools and duplicate names", () => {
		const dir = mkdtempSync(join(tmpdir(), "hydra-heads-"));
		dirs.push(dir);
		expect(checkHeads([head(dir, "arith")])).toEqual(["arith"]);
		expect(() => checkHeads([head(dir, "acting", "read")])).toThrow("uses tools");
		expect(() => checkHeads([head(dir, "arith"), head(dir, "arith")])).toThrow("two heads are named arith");
		expect(() => checkHeads([])).toThrow("no heads given");
	});
});
