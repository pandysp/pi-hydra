/**
 * pi-hydra for Flue 3 agents (`pi-hydra/flue`): the Pi Durable extension,
 * mounted on the agent's own conversation. Delegates and harness prompts
 * select the root agent's extensions too, so the root is checked here.
 *
 * pi session 71e424e8-367a-426a-98f1-d137fa80fd84, 2026-12-08.
 */
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { useExtension } from "@flue/runtime";
import { hydraExtension } from "./durable.ts";
import type { HydraOptions } from "./durable.ts";

export { checkHeads, readReviews, supportsApi } from "./durable.ts";
export type { HeadRecord, Review } from "./durable.ts";

/** Call inside the agent function with the paths of the head files that check its answers. */
export function useHydra(heads: string[], options: Pick<HydraOptions, "maxRounds"> = {}): void {
	useExtension(hydraExtension({ ...options, heads, reviews: (api) => api.conversationId === ROOT_CONVERSATION_ID }));
}
