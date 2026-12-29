/**
 * Structured `/plan [prompt]` command for @bismawy/pi-arnative.
 *
 * Reuses the interactive question pipeline from `ask-user.ts`, inspects `cwd`
 * for existing `AGENTS.md` / `PLAN.md` files, and sends a structured planning
 * prompt that splits durable repo guidance (`AGENTS.md`) from the active
 * milestone plan (`PLAN.md`) with conditional Mermaid diagrams.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { buildPlanInterviewContext, formatPlanPrompt, inspectPlanWorkspace } from "../plan.ts";
import { deliverInterviewPrompt, runQuestionInterview } from "./ask-user.ts";

export async function runPlanCommand(
	pi: Pick<ExtensionAPI, "sendUserMessage">,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const workspace = inspectPlanWorkspace(ctx.cwd || process.cwd());
	const outcome = await runQuestionInterview(args, ctx, {
		commandName: "/plan",
		pickerTitle: "Plan",
		pickerDescription: (targetModel) => `Project or feature to plan via ${targetModel}.`,
		placeholder: "e.g. Build a multi-tenant billing service",
		context: buildPlanInterviewContext(workspace),
	});
	if (!outcome) return;

	await deliverInterviewPrompt(pi, ctx, formatPlanPrompt(outcome.topic, outcome.result, workspace), "Plan");
}

export default function registerPlan(pi: ExtensionAPI): void {
	pi.registerCommand("plan", {
		description: "Interview and split a plan into local AGENTS.md and PLAN.md (/plan [prompt])",
		handler: (args, ctx) => runPlanCommand(pi, args, ctx),
	});
}
