import { Type } from "typebox";
import { EXECUTABLE_TOOL_NAMES, HEAD_LIFETIMES, isValidHeadName, OBSERVATION_DELIVERIES, OBSERVER_DELIVERY_GUIDANCE } from "./utils.ts";
import type { HeadLifetimeName, ObservationDelivery } from "./utils.ts";

/**
 * The driver and every head are shown the same tool description. They have to
 * be, or the replayed request stops matching and the cache saving is lost.
 *
 * The rules about which fields go together are checked in code rather than
 * expressed in the schema. Written the schema way, Anthropic models were
 * measured calling the tool with no arguments at all on the first try, then
 * correcting themselves after being told off. Flattening it keeps the same
 * rules and the same public shape without provoking that.
 */
// pi-ai's StringEnum, kept here: since pi-ai 1.8 it returns a pi-schema type,
// which TypeBox's Type.Object cannot type. The JSON schema is the same.
// pi session 71e424e8, 2026-12-08
function StringEnum<const T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }) {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

export const hydraToolParameters = Type.Object(
	{
		action: StringEnum(["manage_heads", "complete_observation"] as const, {
			description: "Add or remove heads, or finish a head's check",
		}),
		operation: Type.Optional(StringEnum(["add", "remove"] as const, { description: "manage_heads only" })),
		head: Type.Optional(
			Type.String({
				minLength: 1,
				description: "manage_heads only: a head file's name, or a new name for a head without a file",
			}),
		),
		lifetime: Type.Optional(
			StringEnum(HEAD_LIFETIMES, {
				description:
					'manage_heads add only. "ongoing" (default): the head checks after each response of the main assistant until it is removed. "once": one check, which starts with your next response and sees the conversation up to this call; it runs in the background, then the head is gone and nothing is saved. Its feedback reaches you later, and if it sends none, Hydra tells you how the check ended.',
			}),
		),
		instructions: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					'manage_heads add only: instructions for a head without a file; no file is written. Needs lifetime "once". Omit to use the head file named by head.',
			}),
		),
		tools: Type.Optional(
			Type.Array(Type.String(), {
				description:
					`manage_heads add with instructions only: tools that head may use for its work, from exactly these names: ${EXECUTABLE_TOOL_NAMES.join(", ")}. Omit for the main assistant's own tools; [] for none (it only judges). Every head can always report back.`,
			}),
		),
		delivery: Type.Optional(
			StringEnum(OBSERVATION_DELIVERIES, {
				description:
					"complete_observation only: none=nothing to report; steer=message to the main assistant without stopping it",
			}),
		),
		message: Type.String({
			maxLength: 1000,
			description:
				'For manage_heads, briefly explain the change. For complete_observation, use "" with none; otherwise give short feedback, ideally under 240 characters.',
		}),
	},
	{ additionalProperties: false },
);

/** Where an added head's instructions come from: its file, or the call itself. */
export type HeadSource = { kind: "file" } | { kind: "inline"; instructions: string; tools: string[] | undefined };

/** How long an added head lives. */
export type HeadLifetime = { kind: "ongoing" } | { kind: "once" };

export interface AddHeadParams {
	action: "manage_heads";
	operation: "add";
	head: string;
	message: string;
	source: HeadSource;
	lifetime: HeadLifetime;
}

export interface RemoveHeadParams {
	action: "manage_heads";
	operation: "remove";
	head: string;
	message: string;
}

export type ManageHeadsParams = AddHeadParams | RemoveHeadParams;

export interface CompleteObservationParams {
	action: "complete_observation";
	delivery: ObservationDelivery;
	message: string;
}

export type HydraToolParams = ManageHeadsParams | CompleteObservationParams;

/**
 * Reads a head's decision back out of a tool call without running anything.
 * The call is only accepted if it was the only one in the turn and already
 * passes the same checks a real call would.
 */
export function completionFromHydraToolCalls(content: readonly unknown[]): CompleteObservationParams | null {
	const calls = content.filter(
		(item): item is { type: "toolCall"; name: string; arguments: RawHydraToolParams } =>
			typeof item === "object" && item !== null && (item as { type?: unknown }).type === "toolCall",
	);
	if (calls.length !== 1 || calls[0].name !== "hydra") return null;
	try {
		const params = validateHydraToolParams(calls[0].arguments);
		return params.action === "complete_observation" ? params : null;
	} catch {
		return null;
	}
}

/** What a hydra tool call looks like before anything has been checked. */
export interface RawHydraToolParams {
	action: "manage_heads" | "complete_observation";
	operation?: "add" | "remove";
	head?: string;
	lifetime?: HeadLifetimeName;
	instructions?: string;
	tools?: string[];
	delivery?: ObservationDelivery;
	message: string;
}

function rejectFields(value: RawHydraToolParams, fields: (keyof RawHydraToolParams)[], context: string) {
	const present = fields.filter((field) => value[field] !== undefined);
	if (present.length > 0) {
		throw new Error(`${context} does not accept ${present.join(", ")}`);
	}
}

export function validateHydraToolParams(value: RawHydraToolParams): HydraToolParams {
	if (value.action === "manage_heads") {
		if (value.operation === undefined || value.head === undefined) {
			throw new Error("manage_heads requires operation and head");
		}
		rejectFields(value, ["delivery"], "manage_heads");
		if (value.operation === "remove") {
			rejectFields(value, ["lifetime", "instructions", "tools"], "manage_heads remove");
			return { action: value.action, operation: value.operation, head: value.head, message: value.message };
		}
		return {
			action: value.action,
			operation: value.operation,
			head: value.head,
			message: value.message,
			source: headSource(value),
			lifetime: headLifetime(value),
		};
	}
	if (value.delivery === undefined) {
		throw new Error("complete_observation requires delivery");
	}
	if (!(OBSERVATION_DELIVERIES as readonly string[]).includes(value.delivery)) {
		throw new Error(`complete_observation delivery must be one of ${OBSERVATION_DELIVERIES.join(", ")}`);
	}
	rejectFields(value, ["operation", "head", "lifetime", "instructions", "tools"], "complete_observation");
	return { action: value.action, delivery: value.delivery, message: value.message };
}

function headSource(value: RawHydraToolParams): HeadSource {
	if (value.instructions === undefined) {
		if (value.tools !== undefined) {
			throw new Error("tools is only for a head without a file, described by instructions; a head file sets its own tools");
		}
		return { kind: "file" };
	}
	const instructions = value.instructions.trim();
	if (instructions.length === 0) {
		throw new Error("instructions must not be empty");
	}
	if (!isValidHeadName(value.head?.trim() ?? "")) {
		throw new Error(`"${value.head}" is not a valid name for a head without a file: use lowercase letters, digits and dashes`);
	}
	if (value.tools !== undefined && (!Array.isArray(value.tools) || value.tools.some((tool) => typeof tool !== "string"))) {
		throw new Error("tools must be a list of tool names");
	}
	return { kind: "inline", instructions, tools: value.tools?.map((tool) => tool.trim()) };
}

function headLifetime(value: RawHydraToolParams): HeadLifetime {
	const lifetime = value.lifetime ?? "ongoing";
	if (!(HEAD_LIFETIMES as readonly string[]).includes(lifetime)) {
		throw new Error(`lifetime must be one of ${HEAD_LIFETIMES.join(", ")}`);
	}
	if (lifetime === "once") {
		return { kind: "once" };
	}
	if (value.instructions !== undefined) {
		throw new Error('instructions need lifetime "once": a head without a file checks once. For a head that keeps checking, use a head file');
	}
	return { kind: "ongoing" };
}

export function hydraToolDescription(userHeadDir: string): string {
	return [
		"Manage heads or finish a head's check. A head is a helper model that",
		"sees this conversation and checks or works alongside the main",
		"assistant. `manage_heads` adds or removes one head; explain every",
		"change in `message`. An added head is either a head file (name it in",
		"`head`) or a head without a file, described by `instructions`.",
		'`lifetime` decides how long the head lives; a head without a file needs',
		'lifetime "once". Use "once" for a job (check or do something, then',
		"report). For watching over several steps, use a head file; write a new",
		"one only for a head worth reusing in later sessions. Adding an active",
		"head or removing an inactive one changes nothing; adding an active head",
		'with "once" is an error. When a head changes',
		"the active set, Hydra steers that explanation to the main assistant as",
		"the head. Only a head, during its check, can use",
		"`complete_observation`. Keep feedback short, ideally under 240",
		"characters. Use `none` when there is nothing to report.",
		OBSERVER_DELIVERY_GUIDANCE,
		"Heads are Markdown files in",
		`${userHeadDir} (user) and .pi/hydra (project; only the user can turn a project head on).`,
		"The file header must have `name:` and `description:`. Omit `tools:` to",
		"give the head the main assistant's tools, use `[]` for no tools, or",
		"list allowed tool names separated by commas. `autostart: true`",
		"activates the head in new sessions. No other header keys are allowed.",
		"The body gives the head's instructions: what to check, when to act,",
		"what work to do, and how to finish and report. Hydra rereads the files",
		"on every call.",
	].join(" ");
}

export function isTerminalHydraAction(value: unknown, observingHead: string): boolean {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const params = value as { action?: unknown; operation?: unknown; head?: unknown };
	return (
		params.action === "complete_observation" ||
		(params.action === "manage_heads" &&
			params.operation === "remove" &&
			typeof params.head === "string" &&
			params.head.trim() === observingHead)
	);
}
