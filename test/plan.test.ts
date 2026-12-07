import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setAskMode, setAskModel, type QuestionnaireResult } from "../lib/ask-user.ts";
import { resetPresetCache } from "../lib/preset-store.ts";
import { buildPlanInterviewContext, formatPlanPrompt, inspectPlanWorkspace } from "../lib/plan.ts";
import registerPlan, { runPlanCommand } from "../lib/features/plan.ts";

async function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "arnative-plan-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	resetPresetCache();
	try {
		await fn(dir);
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		resetPresetCache();
		rmSync(dir, { recursive: true, force: true });
	}
}

test("inspectPlanWorkspace detects AGENTS.md and PLAN.md independently", async () => {
	await withTempDir((dir) => {
		assert.deepEqual(inspectPlanWorkspace(dir), { hasAgentsMd: false, hasPlanMd: false });

		writeFileSync(join(dir, "AGENTS.md"), "# Baseline\n", "utf8");
		assert.deepEqual(inspectPlanWorkspace(dir), { hasAgentsMd: true, hasPlanMd: false });

		writeFileSync(join(dir, "PLAN.md"), "# Plan\n", "utf8");
		assert.deepEqual(inspectPlanWorkspace(dir), { hasAgentsMd: true, hasPlanMd: true });
	});
});

test("buildPlanInterviewContext and formatPlanPrompt adapt to existing files and include Mermaid guidance", () => {
	const result: QuestionnaireResult = {
		cancelled: false,
		answers: [
			{
				questionIndex: 0,
				question: "Which runtime should host the API?",
				kind: "option",
				answer: "Cloudflare Workers (Recommended)",
				preview: "Worker -> D1",
			},
		],
	};

	const freshCtx = buildPlanInterviewContext({ hasAgentsMd: false, hasPlanMd: false });
	assert.ok(freshCtx.includes("AGENTS.md does not exist"));
	assert.ok(freshCtx.includes("PLAN.md does not exist"));
	assert.ok(freshCtx.includes("Round 1"));

	const freshPrompt = formatPlanPrompt("Billing API", result, { hasAgentsMd: false, hasPlanMd: false });
	assert.ok(freshPrompt.includes('Plan request for "Billing API":'));
	assert.ok(freshPrompt.includes("- **Which runtime should host the API?** Cloudflare Workers (Recommended)"));
	assert.ok(freshPrompt.includes("Worker -> D1"));
	assert.ok(freshPrompt.includes("Adaptive follow-up (conditional)"));
	assert.ok(freshPrompt.includes("at most 1 follow-up round"));
	assert.ok(freshPrompt.includes("AGENTS.md does not exist: create a concise baseline"));
	assert.ok(freshPrompt.includes("PLAN.md does not exist: create it"));
	assert.ok(freshPrompt.includes("Mermaid 12.1.0"));
	assert.ok(freshPrompt.includes("Pele"));
	assert.ok(freshPrompt.includes("ask_user_question"));

	const existingCtx = buildPlanInterviewContext({ hasAgentsMd: true, hasPlanMd: true });
	assert.ok(existingCtx.includes("AGENTS.md exists in cwd"));
	assert.ok(existingCtx.includes("PLAN.md exists in cwd"));

	const existingPrompt = formatPlanPrompt("Billing API", result, { hasAgentsMd: true, hasPlanMd: true });
	assert.ok(existingPrompt.includes("AGENTS.md already exists: read it first and propose minimal delta edits only"));
	assert.ok(existingPrompt.includes("PLAN.md already exists: read it first"));
});

test("runPlanCommand forwards workspace context to question model and sends split plan prompt", async () => {
	const authoredJson = JSON.stringify({
		questions: [
			{
				header: "Storage",
				question: "Which database should back tenants?",
				multiSelect: false,
				options: [
					{ label: "D1 SQLite (Recommended)", description: "Native Workers binding, low ops." },
					{ label: "Postgres", description: "Rich SQL features, needs connection pooling." },
				],
			},
		],
	});

	await withTempDir(async (dir) => {
		writeFileSync(join(dir, "AGENTS.md"), "# Existing rules\n", "utf8");
		setAskModel("");
		setAskMode("Off");

		const sent: string[] = [];
		let delegatedPrompt = "";
		const mockPi = {
			sendUserMessage: (content: string) => {
				sent.push(content);
			},
		} as never;

		const mockCtx = {
			hasUI: true,
			mode: "rpc",
			cwd: dir,
			model: { provider: "deepseek", id: "deepseek-v4.1-flash" },
			ui: {
				notify: () => {},
				setWidget: () => {},
				select: async (_title: string, items: string[]) => items[0],
				input: async () => "",
			},
			sessionManager: {
				buildContextEntries: () => [],
			},
			modelRegistry: {
				find: (provider: string, id: string) => ({ provider, id }),
				streamSimple: (_model: unknown, payload: { messages?: Array<{ content?: Array<{ text?: string }> | string }> }) => {
					const content = payload.messages?.[0]?.content;
					delegatedPrompt = Array.isArray(content)
						? content.map((b) => b.text ?? "").join("\n")
						: String(content ?? "");
					return {
						result: async () => ({
							content: [{ type: "text", text: authoredJson }],
							stopReason: "stop",
						}),
					};
				},
			},
		} as never;

		await runPlanCommand(mockPi, "Multi-tenant billing", mockCtx);

		assert.ok(delegatedPrompt.includes("AGENTS.md exists in cwd"));
		assert.ok(delegatedPrompt.includes("PLAN.md does not exist"));
		assert.equal(sent.length, 1);
		assert.ok(sent[0]!.includes('Plan request for "Multi-tenant billing":'));
		assert.ok(sent[0]!.includes("D1 SQLite (Recommended)"));
		assert.ok(sent[0]!.includes("AGENTS.md already exists: read it first and propose minimal delta edits only"));
		assert.ok(sent[0]!.includes("PLAN.md does not exist: create it"));
	});
});

test("runPlanCommand cancels silently without sending a message when dialog is dismissed", async () => {
	const authoredJson = JSON.stringify({
		questions: [
			{
				header: "Scope",
				question: "Ship MVP first?",
				multiSelect: false,
				options: [
					{ label: "Yes (Recommended)", description: "Smaller initial surface." },
					{ label: "Full scope", description: "Longer first milestone." },
				],
			},
		],
	});

	await withTempDir(async (dir) => {
		setAskModel("");
		setAskMode("Off");

		const sent: string[] = [];
		const notices: string[] = [];
		const mockPi = {
			sendUserMessage: (content: string) => {
				sent.push(content);
			},
		} as never;

		const mockCtx = {
			hasUI: true,
			mode: "rpc",
			cwd: dir,
			model: { provider: "deepseek", id: "deepseek-v4.1-flash" },
			ui: {
				notify: (msg: string) => notices.push(msg),
				setWidget: () => {},
				select: async () => undefined,
				input: async () => "",
			},
			sessionManager: {
				buildContextEntries: () => [],
			},
			modelRegistry: {
				find: (provider: string, id: string) => ({ provider, id }),
				streamSimple: () => ({
					result: async () => ({
						content: [{ type: "text", text: authoredJson }],
						stopReason: "stop",
					}),
				}),
			},
		} as never;

		await runPlanCommand(mockPi, "MVP check", mockCtx);

		assert.equal(sent.length, 0);
		assert.ok(notices.some((n) => n.includes("Plan interview cancelled")));
	});
});

test("registerPlan registers /plan command without extra lifecycle listeners", () => {
	const commands: string[] = [];
	const events: string[] = [];
	registerPlan({
		registerCommand: (name: string) => commands.push(name),
		on: (name: string) => events.push(name),
	} as never);
	assert.deepEqual(commands, ["plan"]);
	assert.deepEqual(events, []);
});
