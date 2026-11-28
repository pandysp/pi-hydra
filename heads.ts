/**
 * The head registry: which heads exist and which are active.
 *
 * Heads: one markdown file per head, name and capabilities in the
 * frontmatter, instruction in the body. Two directories, re-read at every
 * agent_start and hydra tool call so edits apply to the next observation
 * without a reload. A project head shadows a same-named user head; both
 * loads are announced, since project files are repo-controlled prompts.
 * pi's folder trust does not cover .pi/hydra, so a project head runs only
 * after the user turned it on themselves (approve): the approval is kept in
 * a file of Hydra's own and holds while the head's tools stay the same.
 *
 * The registry owns the head map and the active set; pi effects (file
 * system, messaging, config persistence, the footer refresh) sit behind
 * the gateway, built per call in index.ts.
 */
import { dirname, join } from "node:path";
import { parseHeadFile, sanitizeHeadSet, savedHeadList, savedHeadsThatEnded } from "./utils.ts";
import type { HeadDefinition, HydraConfig } from "./utils.ts";

// Diagnostic heads force a fixed decision so the delivery pipeline can be
// smoke-tested end-to-end. Accepted by /hydra-heads but hidden from its
// completions and the picker.
export const DIAGNOSTIC_PROMPTS = {
	test: `<system-reminder>Developer integration test for the hydra framework. This is not a real review. Call the hydra tool exactly once with action "complete_observation", delivery "steer", and message "hydra test head fired (e2e pipeline verified)". Do nothing else.</system-reminder>`,
} as const;

export type DiscoveredHead = HeadDefinition & { source: "user" | "project" };


export interface HeadRegistryGateway {
	/** readdirSync semantics: throws, with the error's `code` preserved. */
	readDir(dir: string): string[];
	/** readFileSync semantics: throws, with the error's `code` preserved. */
	readFile(path: string): string;
	/** Replaces the file in one step, so a crash leaves the old or the new one. */
	writeFile(path: string, content: string): void;
	isDirectory(path: string): boolean;
	/** ui.notify info: consented informational notices, a headless no-op. */
	announce(message: string): void;
	/** Warning/error with the headless stderr fallback. */
	notify(message: string, level: "warning" | "error"): void;
	/** Tells the main assistant on a head's behalf, without starting a turn. */
	note(head: string, message: string): void;
	/** Deduped warning; the dedup set is shared with the engine in index.ts. */
	warnOnce(message: string): void;
	persistConfig(config: HydraConfig): void;
	/** The active set changed; index.ts refreshes the footer. */
	onActiveSetChanged(): void;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Approved project heads, by project folder and head name, each with the
 * tools it was approved with: "all" for a file without a `tools:` line,
 * else the sorted list. Another tools line needs a new approval.
 */
export type HeadApprovals = Record<string, Record<string, "all" | string[]>>;

export function approvedToolsKey(tools: string[] | undefined): "all" | string[] {
	return tools === undefined ? "all" : [...new Set(tools)].sort();
}

/** Parses the approvals file; a wrong shape is an error, never a partial read. */
export function parseHeadApprovals(text: string): HeadApprovals | { error: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return { error: errorText(error) };
	}
	const isRecord = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	if (!isRecord(parsed)) {
		return { error: "expected an object of project folders" };
	}
	for (const [folder, heads] of Object.entries(parsed)) {
		if (!isRecord(heads)) {
			return { error: `"${folder}" must map head names to their tools` };
		}
		for (const [name, tools] of Object.entries(heads)) {
			if (tools !== "all" && !(Array.isArray(tools) && tools.every((tool) => typeof tool === "string"))) {
				return { error: `head "${name}" in "${folder}" needs "all" or a list of tool names` };
			}
		}
	}
	return parsed as HeadApprovals;
}

function describeTools(tools: string[] | undefined): string {
	return tools === undefined ? "all of yours" : tools.length === 0 ? "none" : tools.join(", ");
}

export class HeadRegistry {
	private heads = new Map<string, DiscoveredHead>();
	// The active head set: one observation fans out per head, in parallel.
	// Either a single diagnostic head or any number of product heads; the
	// two never mix, since the diagnostics' one-shot revert restores
	// productHeads. Empty means hydra observes nothing.
	private activeHeads: string[] = [];
	private productHeads: string[] = [];
	private announcedDiscovery = "";
	// The folder holding the .pi/hydra the project heads came from.
	private projectFolder: string | null = null;

	private readonly catalog = {
		exists: (name: string) => this.exists(name),
		isDiagnostic: (name: string) => name in DIAGNOSTIC_PROMPTS,
	};

	constructor(
		private readonly userHeadDir: string,
		private readonly approvalsPath: string,
	) {}

	private findProjectHeadDir(gateway: HeadRegistryGateway, cwd: string): string | null {
		let current = cwd;
		while (true) {
			const candidate = join(current, ".pi", "hydra");
			if (gateway.isDirectory(candidate)) {
				return candidate;
			}
			const parent = dirname(current);
			if (parent === current) {
				return null;
			}
			current = parent;
		}
	}

	private loadHeadsFromDir(
		gateway: HeadRegistryGateway,
		dir: string,
		source: "user" | "project",
	): Map<string, DiscoveredHead> {
		const loaded = new Map<string, DiscoveredHead>();
		let files: string[];
		try {
			// Copy before sorting: the gateway's array is the caller's, not ours.
			files = [...gateway.readDir(dir)].sort();
		} catch (error) {
			// ENOENT means no heads; anything else (EACCES, ENOTDIR) hides
			// real head files and must not read as deliberate emptiness.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				gateway.warnOnce(`hydra: cannot read head dir ${dir}: ${errorText(error)}`);
			}
			return loaded;
		}
		for (const file of files) {
			if (!file.endsWith(".md")) {
				continue;
			}
			let parsed: ReturnType<typeof parseHeadFile>;
			try {
				parsed = parseHeadFile(gateway.readFile(join(dir, file)));
			} catch (error) {
				gateway.warnOnce(`hydra: failed to read ${join(dir, file)}: ${errorText(error)}`);
				continue;
			}
			if ("error" in parsed) {
				gateway.warnOnce(`hydra: skipping ${join(dir, file)}: ${parsed.error}`);
				continue;
			}
			const { head } = parsed;
			if (head.name in DIAGNOSTIC_PROMPTS) {
				gateway.warnOnce(`hydra: skipping ${join(dir, file)}: "${head.name}" is a reserved diagnostic name`);
				continue;
			}
			if (loaded.has(head.name)) {
				gateway.warnOnce(`hydra: duplicate head "${head.name}" in ${dir}; keeping the first file`);
				continue;
			}
			loaded.set(head.name, { ...head, source });
		}
		return loaded;
	}

	discover(gateway: HeadRegistryGateway, cwd: string): void {
		const merged = this.loadHeadsFromDir(gateway, this.userHeadDir, "user");
		const projectDir = this.findProjectHeadDir(gateway, cwd);
		this.projectFolder = projectDir ? dirname(dirname(projectDir)) : null;
		const project = projectDir
			? this.loadHeadsFromDir(gateway, projectDir, "project")
			: new Map<string, DiscoveredHead>();
		const shadowed: string[] = [];
		for (const [name, head] of project) {
			if (merged.has(name)) {
				shadowed.push(name);
			}
			merged.set(name, head);
		}
		this.heads = merged;

		// Announce project heads once per distinct discovery result, not on
		// every rediscovery (which runs at each agent_start and tool call).
		// Losing the project dir clears the memo, so heads that come back
		// (a branch switch away and back) are announced again rather than
		// loading silently.
		if (project.size > 0 && projectDir) {
			const signature = `${projectDir}|${[...project.keys()].join(",")}|${shadowed.join(",")}`;
			if (signature !== this.announcedDiscovery) {
				this.announcedDiscovery = signature;
				gateway.announce(`hydra: project heads from ${projectDir}: ${[...project.keys()].join(", ")}`);
				if (shadowed.length > 0) {
					gateway.notify(`hydra: project head shadows your user head: ${shadowed.join(", ")}`, "warning");
				}
			}
		} else {
			this.announcedDiscovery = "";
		}

		// A vanished file must not leave a ghost in the active set; dropping
		// it with a notice beats observing with a head that no longer exists.
		// productHeads is pruned unconditionally: while a diagnostic holds the
		// active set nothing active vanishes, but the one-shot revert would
		// otherwise restore a head whose file is gone (observed with an empty
		// instruction and, absent a tools: list, full tool access).
		const pruned = this.activeHeads.filter((name) => this.exists(name));
		this.productHeads = this.productHeads.filter((name) => this.exists(name));
		if (pruned.length !== this.activeHeads.length) {
			const dropped = this.activeHeads.filter((name) => !this.exists(name));
			this.activeHeads = pruned;
			gateway.onActiveSetChanged();
			for (const name of dropped) {
				gateway.note(name, "this head's file is missing or invalid, so it is no longer active.");
			}
		}

		// A project that changed an active head's tools line needs the user's
		// approval again; until then the head is off, and both sides hear why.
		// productHeads too, or a diagnostic's revert would bring it back.
		const lapsed = this.unapproved(gateway, [...new Set([...this.activeHeads, ...this.productHeads])]);
		this.productHeads = this.productHeads.filter((name) => !lapsed.includes(name));
		if (lapsed.length > 0) {
			this.activeHeads = this.activeHeads.filter((name) => !lapsed.includes(name));
			gateway.onActiveSetChanged();
			for (const name of lapsed) {
				gateway.notify(this.waitingMessage(name), "warning");
				gateway.note(name, "this project head is not approved with its current tools, so it is off until the user turns it on again.");
			}
		}
	}

	private readApprovals(gateway: HeadRegistryGateway): HeadApprovals {
		let text: string;
		try {
			text = gateway.readFile(this.approvalsPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				gateway.warnOnce(`hydra: cannot read ${this.approvalsPath}: ${errorText(error)}; no project head counts as approved`);
			}
			return {};
		}
		const approvals = parseHeadApprovals(text);
		if ("error" in approvals) {
			gateway.warnOnce(`hydra: ${this.approvalsPath} is damaged (${approvals.error}), so no project head counts as approved; approving one replaces the file`);
			return {};
		}
		return approvals;
	}

	// The project heads among names that the user has not approved with
	// their current tools. User heads and diagnostics need no approval.
	private unapproved(gateway: HeadRegistryGateway, names: readonly string[]): string[] {
		const project = names.filter((name) => this.get(name)?.source === "project");
		if (project.length === 0 || this.projectFolder === null) {
			return project;
		}
		const approved = this.readApprovals(gateway)[this.projectFolder] ?? {};
		return project.filter(
			(name) => JSON.stringify(approved[name]) !== JSON.stringify(approvedToolsKey(this.get(name)?.tools)),
		);
	}

	needsApproval(gateway: HeadRegistryGateway, name: string): boolean {
		return this.unapproved(gateway, [name]).length > 0;
	}

	waitingMessage(name: string): string {
		return `hydra: project head "${name}" (tools: ${describeTools(this.get(name)?.tools)}) is waiting for your approval: turn it on with /hydra-heads ${name} or start pi with --hydra-heads ${name}`;
	}

	/**
	 * Records that the user turned these heads on themselves: only the heads
	 * command, the picker and the --hydra-heads flag call this, never the
	 * hydra tool, autostart or a saved set. Returns false, after an error,
	 * when the approval could not be saved.
	 */
	approve(gateway: HeadRegistryGateway, names: readonly string[]): boolean {
		const pending = this.unapproved(gateway, names);
		if (pending.length === 0 || this.projectFolder === null) {
			return true;
		}
		const approvals = this.readApprovals(gateway);
		const folder = { ...approvals[this.projectFolder] };
		for (const name of pending) {
			folder[name] = approvedToolsKey(this.get(name)?.tools);
		}
		approvals[this.projectFolder] = folder;
		try {
			gateway.writeFile(this.approvalsPath, `${JSON.stringify(approvals, null, "\t")}\n`);
		} catch (error) {
			gateway.notify(`hydra: could not save your approval of ${pending.join(", ")} in ${this.approvalsPath}: ${errorText(error)}`, "error");
			return false;
		}
		return true;
	}

	exists(name: string): boolean {
		return this.heads.has(name) || name in DIAGNOSTIC_PROMPTS;
	}

	names(): string[] {
		return [...this.heads.keys()].sort();
	}

	get(name: string): DiscoveredHead | undefined {
		return this.heads.get(name);
	}

	list(): DiscoveredHead[] {
		return this.names().map((name) => this.get(name)).filter((head): head is DiscoveredHead => head !== undefined);
	}

	isActive(name: string): boolean {
		return this.activeHeads.includes(name);
	}

	activeSet(): readonly string[] {
		return this.activeHeads;
	}

	// A head's executable allowance: diagnostics never act; a head file's
	// omitted `tools:` means everything, `[]` means judging only.
	headTools(name: string): string[] | undefined {
		if (name in DIAGNOSTIC_PROMPTS) {
			return [];
		}
		return this.get(name)?.tools;
	}

	// Records the last set that had no diagnostic head in it, which is what a
	// diagnostic reverts to after firing once. Deliberate set changes come
	// through here. Two paths do not: discovery, which prunes both lists
	// itself when a head file disappears, and the diagnostic revert, which
	// reads productHeads back into the active set. Every set comes in through
	// here, so no route can start a project head the user has not approved;
	// each one left out says how to approve it.
	private adoptHeadSet(gateway: HeadRegistryGateway, requested: string[]) {
		const waiting = this.unapproved(gateway, requested);
		for (const name of waiting) {
			gateway.warnOnce(this.waitingMessage(name));
		}
		const headsList = requested.filter((name) => !waiting.includes(name));
		this.activeHeads = headsList;
		if (!headsList.some((name) => name in DIAGNOSTIC_PROMPTS)) {
			this.productHeads = headsList;
		}
	}

	private savedConfig(): HydraConfig {
		return { heads: this.activeHeads };
	}

	/**
	 * Activates one head file. The caller has already checked the call against
	 * the rules (names, lifetimes, active state).
	 */
	addHead(gateway: HeadRegistryGateway, name: string) {
		if (!this.setHeadSet(gateway, [...this.activeHeads, name])) {
			throw new Error(`hydra: could not activate "${name}"`);
		}
	}

	// Every user-facing surface routes through here: the flag, the picker, the
	// command and the hydra tool. Returns false when nothing usable was asked
	// for, and leaves the current set alone, so a typo cannot silently turn
	// hydra off. The flag, the picker and the command call approve first.
	setHeadSet(gateway: HeadRegistryGateway, requested: string[]): boolean {
		const next = sanitizeHeadSet(requested, this.catalog);
		if (next.unknown.length > 0) {
			gateway.notify(
				`hydra: unknown head: ${next.unknown.join(", ")}. available: ${this.names().join(", ") || "none"}`,
				"warning",
			);
		}
		if (next.heads.length === 0) {
			return false;
		}
		this.adoptHeadSet(gateway, next.heads);
		gateway.persistConfig(this.savedConfig());
		gateway.onActiveSetChanged();
		return true;
	}

	/**
	 * Takes one head out of the active set; removing the last one empties it
	 * on purpose.
	 */
	removeHead(gateway: HeadRegistryGateway, name: string) {
		const remaining = this.activeHeads.filter((active) => active !== name);
		if (remaining.length > 0) {
			this.setHeadSet(gateway, remaining);
		} else {
			this.clearHeadSet(gateway);
		}
	}

	// The deliberate "observe nothing" state; distinct from setHeadSet, which
	// refuses to empty the set by accident (e.g. a typo'd name).
	clearHeadSet(gateway: HeadRegistryGateway) {
		this.adoptHeadSet(gateway, []);
		gateway.persistConfig(this.savedConfig());
		gateway.onActiveSetChanged();
	}

	applyConfig(gateway: HeadRegistryGateway, config: HydraConfig) {
		const saved = savedHeadList(config);
		if (saved === null) {
			return;
		}
		const ended = savedHeadsThatEnded(config);
		if (ended.length > 0) {
			gateway.notify(
				`hydra: Hydra no longer supports heads that end on a condition, so these saved heads were not restored: ${ended.join(", ")}. Add them again if you still want them.`,
				"warning",
			);
		}
		const next = sanitizeHeadSet(saved.filter((name) => !ended.includes(name)), this.catalog);
		if (next.unknown.length > 0) {
			gateway.notify(`hydra: saved head no longer exists: ${next.unknown.join(", ")}`, "warning");
		}
		this.adoptHeadSet(gateway, next.heads);
	}

	/**
	 * Another point in the conversation starts from no heads; its saved set or
	 * the launch default is applied after. Nothing of the branch left behind
	 * survives, not even when what follows matches no head.
	 */
	resetForBranch(gateway: HeadRegistryGateway) {
		this.adoptHeadSet(gateway, []);
	}

	// Cold-start default: the heads whose files say autostart. Consulted only
	// when the session has neither a flag nor a saved set, and deliberately
	// not persisted, so tomorrow's session reads tomorrow's files.
	applyAutostart(gateway: HeadRegistryGateway) {
		this.adoptHeadSet(
			gateway,
			[...this.heads.values()]
				.filter((head) => head.autostart)
				.map((head) => head.name)
				.sort(),
		);
	}

	// Diagnostic heads are one-shot: revert before routing, otherwise their
	// steer re-triggers itself forever (a steer sent while idle starts a run
	// whose run-end observation would steer again).
	revertDiagnosticAfterFire(gateway: HeadRegistryGateway, head: string) {
		if (head in DIAGNOSTIC_PROMPTS && this.activeHeads.length === 1 && this.activeHeads[0] === head) {
			this.activeHeads = this.productHeads;
			gateway.persistConfig(this.savedConfig());
			gateway.onActiveSetChanged();
			gateway.announce(
				`hydra: diagnostic head "${head}" fired once; reverting to ${this.productHeads.join("+") || "no heads"}`,
			);
		}
	}
}
