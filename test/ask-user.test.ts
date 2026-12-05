import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	ASK_TOOL_NAME,
	CUSTOM_ROW_LABEL,
	activeAskMode,
	activeAskModel,
	activeAskThinking,
	buildDelegationUserPrompt,
	buildQuestionnaireResponse,
	extractSessionSnippet,
	normalizeQuestions,
	parseDelegatedResponse,
	parseModelSpec,
	prepareAskArguments,
	sanitizeDelegatedQuestions,
	setAskMode,
	setAskModel,
	setAskThinking,
	validateQuestions,
	type QuestionData,
	type QuestionnaireResult,
} from "../lib/ask-user.ts";
import registerAskUser, { AskUserDialog, formatInterviewPrompt, reconcileAskTool, resolveQuestions, runAskCommand } from "../lib/features/ask-user.ts";
import { resetPresetCache } from "../lib/preset-store.ts";
import { stripAnsi } from "../lib/ansi.ts";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as never;

const sampleQuestion: QuestionData = {
	header: "Storage",
	question: "Which storage backend should we use?",
	multiSelect: false,
	options: [
		{
			label: "SQLite (Recommended)",
			description: "Zero-setup local persistence with single-file backups.",
			preview: "CREATE TABLE items (id INTEGER PRIMARY KEY);",
		},
		{
			label: "JSON file",
			description: "Human-readable flat file; slower on large datasets.",
		},
	],
};

function withFixtureConfig(run: () => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "arnative-ask-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	resetPresetCache();
	return Promise.resolve()
		.then(run)
		.finally(() => {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
			resetPresetCache();
			rmSync(dir, { recursive: true, force: true });
		});
}

test("config persistence: ask model, mode, and thinking default and round-trip", async () => {
	await withFixtureConfig(() => {
		assert.equal(activeAskModel(), "");
		assert.equal(activeAskMode(), "Hybrid");
		assert.equal(activeAskThinking(), "low");

		setAskModel("google/gemini-4-neon");
		setAskMode("Refine");
		setAskThinking("high");
		resetPresetCache();

		assert.equal(activeAskModel(), "google/gemini-4-neon");
		assert.equal(activeAskMode(), "Refine");
		assert.equal(activeAskThinking(), "high");

		assert.deepEqual(parseModelSpec("google/gemini-4-neon"), { provider: "google", modelId: "gemini-4-neon" });
		assert.deepEqual(parseModelSpec("magpie/remote/agy-cli/gemini-4-neon"), {
			provider: "magpie",
			modelId: "remote/agy-cli/gemini-4-neon",
		});
		assert.equal(parseModelSpec(""), null);
		assert.equal(parseModelSpec("noslash"), null);
	});
});

test("prepareAskArguments parses double-encoded JSON arrays and validateQuestions enforces guards", () => {
	const prepared = prepareAskArguments({
		questions: JSON.stringify([sampleQuestion]),
		ambiguities: JSON.stringify(["Storage engine"]),
	}) as { questions: QuestionData[]; ambiguities: string[] };
	assert.equal(Array.isArray(prepared.questions), true);
	assert.equal(prepared.ambiguities[0], "Storage engine");

	assert.equal(validateQuestions(normalizeQuestions([sampleQuestion])).ok, true);

	const reserved = validateQuestions([
		{
			...sampleQuestion,
			options: [
				{ label: "Other", description: "bad" },
				{ label: "SQLite", description: "ok" },
			],
		},
	]);
	assert.equal(reserved.ok, false);
	if (!reserved.ok) assert.equal(reserved.error, "reserved_label");

	const dup = validateQuestions([
		{
			...sampleQuestion,
			options: [
				{ label: "SQLite", description: "a" },
				{ label: "sqlite", description: "b" },
			],
		},
	]);
	assert.equal(dup.ok, false);
	if (!dup.ok) assert.equal(dup.error, "duplicate_option_label");
});

test("parseDelegatedResponse strips markdown fences, caps headers/labels, and drops reserved options", () => {
	const raw = `Sure, here is the JSON:
\`\`\`json
{
  "questions": [
    {
      "header": "Architecture Choice Over 16 Chars",
      "question": "Pilih arsitektur yang diinginkan?",
      "multiSelect": false,
      "options": [
        { "label": "Hybrid (Recommended)", "description": "Refine + Author fleksibel." },
        { "label": "Other", "description": "Should be stripped" },
        { "label": "Refine only", "description": "Hanya audit draft." }
      ]
    }
  ]
}
\`\`\``;
	const parsed = parseDelegatedResponse(raw);
	assert.ok(parsed);
	assert.equal(parsed.length, 1);
	assert.ok(parsed[0]!.header.length <= 16);
	assert.deepEqual(
		parsed[0]!.options.map((o) => o.label),
		["Hybrid (Recommended)", "Refine only"],
	);
	assert.equal(validateQuestions(parsed).ok, true);
	assert.equal(sanitizeDelegatedQuestions([{ question: "Only one opt?", header: "One", options: [{ label: "A", description: "a" }] }]), null);
});

test("extractSessionSnippet captures compaction summary and recent user/assistant turns within budget", () => {
	const snippet = extractSessionSnippet([
		{ type: "compaction", summary: "User is building pi-arnative ask tool." },
		{ type: "message", message: { role: "user", content: "Buatkan fitur kustom model pertanyaan." } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Baik, berikut desainnya." }] } },
	]);
	assert.equal(snippet.lastUserMessage, "Buatkan fitur kustom model pertanyaan.");
	assert.equal(snippet.recentTurns.length, 3);
	const prompt = buildDelegationUserPrompt("author", { goal: "Clarify scope", ambiguities: ["UI scope"] }, snippet);
	assert.ok(prompt.includes("Recent conversation"));
	assert.ok(prompt.includes("Unresolved ambiguities"));
});

test("resolveQuestions delegates in Refine and Hybrid Author modes and falls back safely on failure", async () => {
	const upgradedJson = JSON.stringify({
		questions: [
			{
				header: "DB Engine",
				question: "Which storage engine fits your deployment?",
				multiSelect: false,
				options: [
					{ label: "SQLite (Recommended)", description: "Single file, zero ops." },
					{ label: "Postgres", description: "Multi-writer concurrent scaling." },
				],
			},
		],
	});

	let calls = 0;
	const mockCtx = {
		model: { provider: "deepseek", id: "deepseek-v4.1-flash" },
		ui: { setWidget: () => {} },
		sessionManager: {
			buildContextEntries: () => [{ type: "message", message: { role: "user", content: "Add persistence." } }],
		},
		modelRegistry: {
			find: (p: string, id: string) => (p === "google" && id === "gemini-4-neon" ? { provider: p, id } : undefined),
			streamSimple: () => {
				calls++;
				return {
					result: async () => ({
						content: [{ type: "text", text: upgradedJson }],
						stopReason: "stop",
					}),
				};
			},
		},
	} as never;

	// Refine mode upgrades drafted questions
	const refined = await resolveQuestions(
		{ questions: [sampleQuestion] },
		mockCtx,
		undefined,
		{ mode: "Hybrid", modelSpec: "google/gemini-4-neon", thinking: "low" },
	);
	assert.ok(!("error" in refined));
	assert.equal(refined.delegatedAction, "refined");
	assert.equal(refined.delegatedModel, "google/gemini-4-neon");
	assert.equal(refined.questions[0]!.header, "DB Engine");
	assert.equal(calls, 1);

	// Hybrid Author mode creates questions from goal + ambiguities without drafted questions
	const authored = await resolveQuestions(
		{ goal: "Add persistence", ambiguities: ["SQLite vs Postgres"] },
		mockCtx,
		undefined,
		{ mode: "Hybrid", modelSpec: "google/gemini-4-neon", thinking: "low" },
	);
	assert.ok(!("error" in authored));
	assert.equal(authored.delegatedAction, "authored");
	assert.equal(authored.questions[0]!.header, "DB Engine");
	assert.equal(calls, 2);

	// Same active model skips redundant self-delegation on refine
	const sameActiveCtx = {
		...(mockCtx as object),
		model: { provider: "google", id: "gemini-4-neon" },
	} as never;
	const skipped = await resolveQuestions(
		{ questions: [sampleQuestion] },
		sameActiveCtx,
		undefined,
		{ mode: "Hybrid", modelSpec: "google/gemini-4-neon" },
	);
	assert.ok(!("error" in skipped));
	assert.equal(skipped.delegatedAction, undefined);
	assert.equal(calls, 2);

	// Failure falls back to valid drafted questions
	const failingCtx = {
		...(mockCtx as object),
		modelRegistry: {
			find: () => ({ provider: "google", id: "gemini-4-neon" }),
			streamSimple: () => ({
				result: async () => {
					throw new Error("upstream 503");
				},
			}),
		},
	} as never;
	const fallback = await resolveQuestions(
		{ questions: [sampleQuestion] },
		failingCtx,
		undefined,
		{ mode: "Hybrid", modelSpec: "google/gemini-4-neon" },
	);
	assert.ok(!("error" in fallback));
	assert.equal(fallback.delegatedAction, "fallback");
	assert.equal(fallback.questions[0]!.header, "Storage");
	assert.ok(fallback.fallbackReason?.includes("503"));
});

test("AskUserDialog supports single-select, multi-select, custom input, preview, and envelope formatting", () => {
	let result: QuestionnaireResult | undefined;
	const q2: QuestionData = {
		header: "Features",
		question: "Which features should we enable?",
		multiSelect: true,
		options: [
			{ label: "Caching", description: "Speed up repeated reads." },
			{ label: "Metrics", description: "Expose timing counters." },
		],
	};

	const dialog = new AskUserDialog(mockTheme, [sampleQuestion, q2], {
		delegatedLabel: "google/gemini-4-neon (refined)",
		onDone: (r) => {
			result = r;
		},
		requestRender: () => {},
	});

	// Side-by-side preview renders at wide widths
	const wideLines = dialog.render(110).map(stripAnsi);
	assert.ok(wideLines.some((l) => l.includes("Question - Arnative")));
	assert.ok(wideLines.some((l) => l.includes("google/gemini-4-neon (refined)")));
	assert.ok(wideLines.some((l) => l.includes("CREATE TABLE items")));
	assert.ok(wideLines.some((l) => l.includes(CUSTOM_ROW_LABEL)));
	assert.ok(wideLines.some((l) => l.includes("[1-2] Pick")));

	// Pick option 1 on question 1 -> auto-advances to question 2
	dialog.handleInput("1");
	// Toggle option 1 & 2 on multi-select question 2, then press Enter to go to Submit tab
	dialog.handleInput(" ");
	dialog.handleInput("\x1b[B"); // down
	dialog.handleInput(" ");
	dialog.handleInput("\r"); // advance to submit tab

	const submitLines = dialog.render(100).map(stripAnsi);
	assert.ok(submitLines.some((l) => l.includes("Review your answers")));

	// Confirm Submit
	dialog.handleInput("\r");
	assert.ok(result);
	assert.equal(result.cancelled, false);
	assert.equal(result.answers.length, 2);
	assert.equal(result.answers[0]!.answer, "SQLite (Recommended)");
	assert.deepEqual(result.answers[1]!.selected, ["Caching", "Metrics"]);

	const env = buildQuestionnaireResponse(result, [sampleQuestion, q2]);
	assert.ok(env.content[0].text.includes('"Which storage backend should we use?"="SQLite (Recommended)"'));
	assert.ok(env.content[0].text.includes("selected preview: CREATE TABLE items"));
	assert.ok(env.content[0].text.includes('"Which features should we enable?"="Caching, Metrics"'));
});

test("AskUserDialog supports custom text entry and Esc cancel", () => {
	let customRes: QuestionnaireResult | undefined;
	const dialog = new AskUserDialog(mockTheme, [sampleQuestion], {
		onDone: (r) => {
			customRes = r;
		},
		requestRender: () => {},
	});
	// Move down twice to land on "Type something."
	dialog.handleInput("\x1b[B");
	dialog.handleInput("\x1b[B");
	dialog.handleInput("\r"); // enter custom editor
	for (const ch of "DuckDB") dialog.handleInput(ch);
	dialog.handleInput("\r"); // submit custom answer
	assert.ok(customRes);
	assert.equal(customRes.cancelled, false);
	assert.equal(customRes.answers[0]!.kind, "custom");
	assert.equal(customRes.answers[0]!.answer, "DuckDB");

	let cancelledRes: QuestionnaireResult | undefined;
	const cancelDialog = new AskUserDialog(mockTheme, [sampleQuestion], {
		onDone: (r) => {
			cancelledRes = r;
		},
		requestRender: () => {},
	});
	cancelDialog.handleInput("\x1b");
	assert.ok(cancelledRes);
	assert.equal(cancelledRes.cancelled, true);
});

test("registerAskUser executes end-to-end through RPC fallback and non-interactive guard", async () => {
	let toolDef: { execute: (...args: unknown[]) => Promise<{ content: [{ type: string; text: string }]; details: QuestionnaireResult }> } | undefined;
	registerAskUser({
		registerTool: (def: typeof toolDef) => {
			toolDef = def;
		},
		registerCommand: () => {},
		on: () => {},
	} as never);
	assert.ok(toolDef);

	const noUi = await toolDef.execute("tc-1", { questions: [sampleQuestion] }, undefined, undefined, { hasUI: false });
	assert.equal(noUi.details.cancelled, true);
	assert.equal(noUi.details.error, "no_ui");

	await withFixtureConfig(async () => {
		const rpc = await toolDef!.execute("tc-2", { questions: [sampleQuestion] }, undefined, undefined, {
			hasUI: true,
			mode: "rpc",
			ui: {
				select: async (_title: string, items: string[]) => items[0],
				input: async () => "",
			},
		});
		assert.equal(rpc.details.cancelled, false);
		assert.equal(rpc.details.answers[0]!.answer, "SQLite (Recommended)");
	});
});

test("reconcileAskTool strips ask_user_question when hasUI is false and restores when true", () => {
	let active = ["read", ASK_TOOL_NAME];
	const mockPi = {
		getActiveTools: () => active,
		setActiveTools: (next: string[]) => {
			active = next;
		},
	} as never;

	reconcileAskTool(mockPi, { hasUI: false } as never);
	assert.deepEqual(active, ["read"]);

	reconcileAskTool(mockPi, { hasUI: true } as never);
	assert.deepEqual(active, ["read", ASK_TOOL_NAME]);

	// Tool registration smoke check
	const registeredTools: string[] = [];
	const registeredCommands: string[] = [];
	const registeredEvents: string[] = [];
	registerAskUser({
		registerTool: (t: { name: string }) => registeredTools.push(t.name),
		registerCommand: (name: string) => registeredCommands.push(name),
		on: (e: string) => registeredEvents.push(e),
	} as never);
	assert.deepEqual(registeredTools, [ASK_TOOL_NAME]);
	assert.deepEqual(registeredCommands, ["ask"]);
	assert.deepEqual(registeredEvents, ["before_agent_start"]);
});

test("runAskCommand falls back to active session model and sends answers to chat via sendUserMessage", async () => {
	const authoredJson = JSON.stringify({
		questions: [
			{
				header: "Cache",
				question: "Which caching layer should we add?",
				multiSelect: false,
				options: [
					{ label: "In-memory LRU (Recommended)", description: "Zero external dependencies, fast per-process." },
					{ label: "Redis", description: "Shared across workers, requires external service." },
				],
			},
		],
	});

	await withFixtureConfig(async () => {
		// Leave askModel unset ("") and askMode "Off" to verify /ask still works via active ctx.model
		setAskModel("");
		setAskMode("Off");

		const sent: string[] = [];
		let lookedUp = "";
		const mockPi = {
			sendUserMessage: (content: string) => {
				sent.push(content);
			},
		} as never;

		const mockCtx = {
			hasUI: true,
			mode: "rpc",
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
				find: (provider: string, id: string) => {
					lookedUp = `${provider}/${id}`;
					return { provider, id };
				},
				streamSimple: () => ({
					result: async () => ({
						content: [{ type: "text", text: authoredJson }],
						stopReason: "stop",
					}),
				}),
			},
		} as never;

		await runAskCommand(mockPi, "Add API caching", mockCtx);

		assert.equal(lookedUp, "deepseek/deepseek-v4.1-flash");
		assert.equal(sent.length, 1);
		assert.ok(sent[0]!.includes('Clarified requirements for "Add API caching":'));
		assert.ok(sent[0]!.includes("In-memory LRU (Recommended)"));
		assert.ok(sent[0]!.includes("Proceed using these decisions."));

		const formatted = formatInterviewPrompt("DB", {
			cancelled: false,
			answers: [{ questionIndex: 0, question: "Engine?", kind: "option", answer: "SQLite" }],
		});
		assert.ok(formatted.includes("- **Engine?** SQLite"));
	});
});
