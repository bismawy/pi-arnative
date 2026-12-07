/**
 * Pure core for `/plan`: workspace file inspection (`AGENTS.md`, `PLAN.md`),
 * interview context hints, and deterministic prompt formatting that splits
 * clarified decisions into a durable `AGENTS.md` baseline and an active `PLAN.md`.
 *
 * Kept free of TUI and Pi runtime side effects so unit tests exercise every
 * branch directly.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { formatAnswerBullets, type QuestionnaireResult } from "./ask-user.ts";

export interface PlanWorkspaceState {
	hasAgentsMd: boolean;
	hasPlanMd: boolean;
}

export function inspectPlanWorkspace(cwd: string): PlanWorkspaceState {
	return {
		hasAgentsMd: existsSync(join(cwd, "AGENTS.md")),
		hasPlanMd: existsSync(join(cwd, "PLAN.md")),
	};
}

/** Context passed to the question model so `/plan` asks high-leverage scoping,
 *  architecture, non-goal, and verification questions. */
export function buildPlanInterviewContext(workspace: PlanWorkspaceState): string {
	const agentsStatus = workspace.hasAgentsMd
		? "AGENTS.md exists in cwd (durable baseline already present; only ask about new project invariants if needed)"
		: "AGENTS.md does not exist in cwd yet";
	const planStatus = workspace.hasPlanMd
		? "PLAN.md exists in cwd (active milestone plan already present)"
		: "PLAN.md does not exist in cwd yet";
	return [
		"Mode: /plan interview (Round 1). The answers will be split into local AGENTS.md (durable repo baseline) and PLAN.md (active milestone plan).",
		`Workspace files: ${agentsStatus}; ${planStatus}.`,
		"Focus Round 1 on foundational scope boundaries, non-goals, architecture/infrastructure choices, and core stack. Downstream details can be asked in a conditional follow-up round if needed.",
	].join("\n");
}

/** Build the structured prompt sent after the `/plan` interview completes. */
export function formatPlanPrompt(
	topic: string,
	result: QuestionnaireResult,
	workspace: PlanWorkspaceState,
): string {
	const decisions = formatAnswerBullets(result);
	const agentsRule = workspace.hasAgentsMd
		? "AGENTS.md already exists: read it first and propose minimal delta edits only. Preserve existing rules and skip AGENTS.md if no durable project-level change is needed."
		: "AGENTS.md does not exist: create a concise baseline (target <= 35 lines) if this is a multi-session project; skip AGENTS.md for trivial one-off tasks.";
	const planRule = workspace.hasPlanMd
		? "PLAN.md already exists: read it first, then update or replace it for this active milestone."
		: "PLAN.md does not exist: create it for this active milestone.";

	return [
		`Plan request for "${topic}":`,
		...decisions,
		"",
		"Follow this workflow before writing any files:",
		"1. Inspect relevant workspace files first (manifest, directory layout, and existing AGENTS.md / PLAN.md if present). Do not edit source code yet.",
		"2. Adaptive follow-up (conditional): if Round 1 answers or workspace inspection expose material unresolved decisions (e.g. auth/roles, data schema, deployment, or key edge cases that change the plan), call `ask_user_question` for at most 1 follow-up round (1-4 targeted questions building on Round 1; never repeat answered topics). Skip this step when scope and architecture are already clear.",
		"3. Split the plan cleanly between two local files:",
		`   - **AGENTS.md** (stable project baseline, target <= 35 lines): Goal (1-2 sentences), Non-goals, Stack & layout, Commands (run/test/lint/build), and durable architectural Invariants. Never duplicate global agent rules or ephemeral task checklists. ${agentsRule}`,
		`   - **PLAN.md** (ephemeral active milestone plan): Objective, Decisions (from all interview rounds with key trade-offs), Scope & target files, Ordered implementation steps with verifiable \`done-criteria\` (test, compiler, command, or runtime oracle), and Risks / open questions. ${planRule}`,
		"   - **Infrastructure / architecture diagram (conditional):** Include one compact `mermaid` code block in `PLAN.md` whenever the plan spans architecture, infrastructure, data/request flow, or 2+ components/services. Use Mermaid 12.1.0 built-in syntax (`flowchart`, `sequenceDiagram`, `erDiagram`, or `stateDiagram-v2`) for compatibility with Pi, GitHub, and Pele; quote node labels with special characters and avoid plugins or JS `click` callbacks. Omit the diagram for trivial or single-file tasks. Only mirror a super-compact (<= 10 nodes) topology in `AGENTS.md` if it is a permanent multi-service architecture.",
		"4. Preview the proposed split (and delta for existing files) concisely, then confirm via `ask_user_question` (`Write both`, `Write PLAN.md only`, `Revise`, or `Cancel`; omit `Write both` if AGENTS.md needs no change).",
		"5. Write only the approved file(s). Once saved, offer to load the ordered steps into `todo` before starting implementation.",
	].join("\n");
}
