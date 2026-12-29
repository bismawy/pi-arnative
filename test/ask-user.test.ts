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
import registerAskUser, {
	AUTHOR_TIMEOUT_MS,
	AskUserDialog,
	DELEGATION_TIMEOUT_MS,
	REMOTE_WAIT_WARN_MS,
	deliverInterviewPrompt,
	formatInterviewPrompt,
	openAskQuestionsDialog,
	reconcileAskTool,
	resolveQuestions,
	runAskCommand,
} from "../lib/features/ask-user.ts";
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

test("prepareAskArguments parses double-encoded JSON arrays, caps over-length header/label, and validateQuestions enforces guards", () => {
	const prepared = prepareAskArguments({
		questions: JSON.stringify([
			{
				...sampleQuestion,
				header: "  Header That Exceeds 16 Chars  ",
				options: [
					{
						label: "A very long option label that definitely exceeds sixty characters in total length",
						description: "Long label gets capped before TypeBox schema checks.",
					},
					{ label: "JSON file", description: "Compact." },
				],
			},
		]),
		ambiguities: JSON.stringify(["Storage engine"]),
	}) as { questions: QuestionData[]; ambiguities: string[] };
	assert.equal(Array.isArray(prepared.questions), true);
	assert.equal(prepared.ambiguities[0], "Storage engine");
	assert.ok(prepared.questions[0]!.header.length <= 16);
	assert.ok(prepared.questions[0]!.options[0]!.label.length <= 60);
	assert.equal(validateQuestions(normalizeQuestions(prepared.questions)).ok, true);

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

test("AskUserDialog supports custom text entry, focus sync, double-Esc guard, Ctrl+C, and raw LF confirm", () => {
	let customRes: QuestionnaireResult | undefined;
	const dialog = new AskUserDialog(mockTheme, [sampleQuestion], {
		onDone: (r) => {
			customRes = r;
		},
		requestRender: () => {},
	});
	dialog.focused = true;
	// Move down twice to land on "Type something."
	dialog.handleInput("\x1b[B");
	dialog.handleInput("\x1b[B");
	dialog.handleInput("\n"); // raw LF confirms even under Kitty protocol
	dialog.render(90);
	assert.equal((dialog as unknown as { customInput: { focused: boolean } }).customInput.focused, true);
	for (const ch of "DuckDB") dialog.handleInput(ch);
	dialog.handleInput("\n"); // submit custom answer via raw LF
	// Duplicate Enter after completion must not fire onDone again
	let doneCalls = 0;
	const dupDialog = new AskUserDialog(mockTheme, [sampleQuestion], {
		onDone: () => {
			doneCalls++;
		},
		requestRender: () => {},
	});
	dupDialog.handleInput("\r");
	dupDialog.handleInput("\r");
	assert.equal(doneCalls, 1);

	assert.ok(customRes);
	assert.equal(customRes.cancelled, false);
	assert.equal(customRes.answers[0]!.kind, "custom");
	assert.equal(customRes.answers[0]!.answer, "DuckDB");

	// Single Esc arms cancel confirmation (guards against stray split ConPTY \x1b); another key disarms; 2nd Esc cancels.
	let nowMs = 10_000;
	let cancelledRes: QuestionnaireResult | undefined;
	const cancelDialog = new AskUserDialog(mockTheme, [sampleQuestion], {
		now: () => nowMs,
		cancelConfirmWindowMs: 1_500,
		onDone: (r) => {
			cancelledRes = r;
		},
		requestRender: () => {},
	});
	cancelDialog.handleInput("\x1b");
	assert.equal(cancelledRes, undefined);
	assert.ok(cancelDialog.render(100).map(stripAnsi).some((l) => l.includes("Press Esc again to cancel")));
	// Non-Esc key clears cancel arm instead of closing
	cancelDialog.handleInput("\x1b[B");
	assert.equal(cancelledRes, undefined);
	// Two Esc presses within window cancel cleanly
	cancelDialog.handleInput("\x1b");
	nowMs += 300;
	cancelDialog.handleInput("\x1b");
	assert.ok(cancelledRes);
	assert.equal(cancelledRes.cancelled, true);

	// Ctrl+C cancels immediately
	let ctrlCRes: QuestionnaireResult | undefined;
	const ctrlCDialog = new AskUserDialog(mockTheme, [sampleQuestion], {
		onDone: (r) => {
			ctrlCRes = r;
		},
		requestRender: () => {},
	});
	ctrlCDialog.handleInput("\x03");
	assert.ok(ctrlCRes);
	assert.equal(ctrlCRes.cancelled, true);
});

test("AskUserDialog shows elapsed wait warning on remote models after REMOTE_WAIT_WARN_MS", () => {
	let nowMs = 1_000;
	const dialog = new AskUserDialog(mockTheme, [sampleQuestion], {
		now: () => nowMs,
		warnLongWait: true,
		onDone: () => {},
		requestRender: () => {},
	});
	try {
		assert.equal(dialog.render(100).map(stripAnsi).some((l) => l.includes("remote timeout risk")), false);
		nowMs += REMOTE_WAIT_WARN_MS + 1_000;
		const warned = dialog.render(110).map(stripAnsi);
		assert.ok(warned.some((l) => l.includes("3m waiting (remote timeout risk)")));
	} finally {
		dialog.dispose();
	}
});

test("openAskQuestionsDialog passes blocked status, closes on AbortSignal, and does not mis-fallback on undefined", async () => {
	let capturedOpts: unknown;
	const ac = new AbortController();
	const abortedPromise = openAskQuestionsDialog(
		{
			mode: "tui",
			ui: {
				custom: (
					factory: (tui: unknown, theme: unknown, kb: unknown, done: (r: QuestionnaireResult) => void) => { dispose?: () => void },
					options?: unknown,
				) => {
					capturedOpts = options;
					return new Promise<QuestionnaireResult>((resolve) => {
						factory({ requestRender: () => {} }, mockTheme, {}, resolve);
					});
				},
				select: async () => {
					throw new Error("should not call select");
				},
			},
		} as never,
		[sampleQuestion],
		{ signal: ac.signal },
	);
	ac.abort();
	const abortedRes = await abortedPromise;
	assert.deepEqual(capturedOpts, { blocked: { kind: "question", message: "Storage" } });
	assert.ok(abortedRes);
	assert.equal(abortedRes.cancelled, true);
	assert.equal(abortedRes.error, "aborted");

	// When ctx.ui.custom exists and resolves undefined (host unable to render), return undefined instead of falling into RPC select.
	let selectCalled = false;
	const undefRes = await openAskQuestionsDialog(
		{
			mode: "tui",
			ui: {
				custom: async () => undefined,
				select: async () => {
					selectCalled = true;
					return undefined;
				},
			},
		} as never,
		[sampleQuestion],
	);
	assert.equal(undefRes, undefined);
	assert.equal(selectCalled, false);
});

test("resolveQuestions handles aborted stopReason and uses longer AUTHOR_TIMEOUT_MS than DELEGATION_TIMEOUT_MS", async () => {
	assert.ok(AUTHOR_TIMEOUT_MS > DELEGATION_TIMEOUT_MS);
	const abortedCtx = {
		model: { provider: "deepseek", id: "deepseek-v4.1-flash" },
		ui: { setWidget: () => {} },
		sessionManager: { buildContextEntries: () => [] },
		modelRegistry: {
			find: () => ({ provider: "google", id: "gemini-4-neon" }),
			streamSimple: () => ({
				result: async () => ({
					content: [],
					stopReason: "aborted",
					errorMessage: "request aborted by upstream",
				}),
			}),
		},
	} as never;

	const authorFail = await resolveQuestions(
		{ goal: "Clarify caching", ambiguities: ["TTL"] },
		abortedCtx,
		undefined,
		{ mode: "Hybrid", modelSpec: "google/gemini-4-neon" },
	);
	assert.ok("error" in authorFail);
	assert.equal(authorFail.error, "delegation_failed");
	assert.ok(authorFail.message.includes("request aborted by upstream"));
});

test("deliverInterviewPrompt queues followUp when busy and restores text to editor if send fails", async () => {
	const sentCalls: Array<{ content: string; options: unknown }> = [];
	const notices: string[] = [];
	const ok = await deliverInterviewPrompt(
		{
			sendUserMessage: (content: string, options?: unknown) => {
				sentCalls.push({ content, options });
			},
		} as never,
		{
			isIdle: () => false,
			ui: {
				notify: (msg: string) => notices.push(msg),
				setEditorText: () => {},
			},
		} as never,
		"Clarified prompt",
		"Ask",
	);
	assert.equal(ok, true);
	assert.equal(sentCalls.length, 1);
	assert.deepEqual(sentCalls[0]!.options, { deliverAs: "followUp" });
	assert.ok(notices.some((n) => n.includes("queued as follow-up")));

	let restored = "";
	const warnNotices: string[] = [];
	const failed = await deliverInterviewPrompt(
		{
			sendUserMessage: () => {
				throw new Error("compaction in progress");
			},
		} as never,
		{
			isIdle: () => true,
			ui: {
				notify: (msg: string) => warnNotices.push(msg),
				setEditorText: (text: string) => {
					restored = text;
				},
			},
		} as never,
		"Clarified prompt",
		"Ask",
	);
	assert.equal(failed, false);
	assert.equal(restored, "Clarified prompt");
	assert.ok(warnNotices.some((n) => n.includes("Restored into editor")));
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
