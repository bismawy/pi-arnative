/**
 * Tests for ADE-style chronological phase progress grouping:
 * - Virtual projection leaves chatContainer.children untouched
 * - Chronological phase grouping (narration + heuristic fallback)
 * - Final conclusion AssistantMessageComponent stays outside below the box
 * - Interactive mouse clicks on phases, [show]/[hide], and [expand all]/[collapse all]
 * - Auto-expand for running and failed phases
 * - Works with Render cache On/Off, Classic fallback, narrow widths, and Ctrl+O sync
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	AssistantMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	initTheme,
} from "@earendil-works/pi-coding-agent";
import { Container, visibleWidth } from "@earendil-works/pi-tui";
import { stripAnsi } from "../lib/ansi.ts";
import {
	attachChatContainer,
	clearRenderCache,
	setRenderCache,
} from "../lib/features/render-cache.ts";
import { activeEditDiff, formatEditDiff, setEditDiff } from "../lib/edit-diff.ts";
import {
	__test,
	activeToolLayout,
	buildPhases,
	classifyTool,
	projectTranscriptChildren,
	setToolLayout,
	syncProgressBoxesExpanded,
	type ToolLike,
} from "../lib/features/progress-group.ts";
import { resetPresetCache } from "../lib/preset-store.ts";

function makeAssistant(
	content: Array<{ type: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>,
): AssistantMessageComponent {
	return new AssistantMessageComponent({
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	} as never);
}

function makeTool(
	name: string,
	id: string,
	args: Record<string, unknown>,
	result?: { text: string; isError?: boolean; durationMs?: number; diff?: string },
	isPartial = false,
): ToolExecutionComponent {
	const comp = new ToolExecutionComponent(
		name,
		id,
		args,
		{},
		undefined,
		{ requestRender: () => {} } as never,
		process.cwd(),
	);
	if (result) {
		comp.updateResult(
			{
				content: [{ type: "text", text: result.text }],
				isError: Boolean(result.isError),
				durationMs: result.durationMs,
				details: result.diff ? { diff: result.diff } : undefined,
			} as never,
			isPartial,
		);
	}
	return comp;
}

function withEnv(fn: () => void): void {
	const dir = mkdtempSync(join(tmpdir(), "arnative-progress-group-"));
	const prevDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	resetPresetCache();
	try {
		initTheme();
		setToolLayout("Grouped");
		setRenderCache("On");
		clearRenderCache();
		fn();
	} finally {
		if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevDir;
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-arnative.renderCache")];
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-arnative.toolLayout")];
		resetPresetCache();
		rmSync(dir, { recursive: true, force: true });
	}
}

async function withEnvAsync(fn: () => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "arnative-progress-group-"));
	const prevDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	resetPresetCache();
	try {
		initTheme();
		setToolLayout("Grouped");
		setRenderCache("On");
		clearRenderCache();
		await fn();
	} finally {
		if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevDir;
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-arnative.renderCache")];
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-arnative.toolLayout")];
		resetPresetCache();
		rmSync(dir, { recursive: true, force: true });
	}
}

function mouseAt(
	type: "press" | "release" | "click",
	x: number,
	y: number,
	width: number,
	height: number,
	clickCount = 1,
) {
	return {
		type,
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height,
		clickCount,
	};
}

test("classifyTool maps explore, edit, run, and other tools accurately", () => {
	assert.equal(classifyTool("ffgrep"), "explore");
	assert.equal(classifyTool("read"), "explore");
	assert.equal(classifyTool("web_search"), "explore");
	assert.equal(classifyTool("edit"), "edit");
	assert.equal(classifyTool("write"), "edit");
	assert.equal(classifyTool("powershell"), "run");
	assert.equal(classifyTool("bash"), "run");
	assert.equal(classifyTool("codemode"), "run");
	assert.equal(classifyTool("ask_user_question"), "other");
});

test("groups chronological phases, keeps conclusion below box, and preserves chatContainer.children", () => {
	withEnv(() => {
		const chat = new Container();
		const user = new UserMessageComponent("Migrate overlay IPC");
		const step1Assistant = makeAssistant([
			{ type: "toolCall", id: "c1", name: "ffgrep", arguments: { pattern: "overlay", path: "host/overlay_ipc.go" } },
			{ type: "toolCall", id: "c2", name: "read", arguments: { path: "host/overlay_ipc.go" } },
		]);
		const t1 = makeTool("ffgrep", "c1", { pattern: "overlay", path: "host/overlay_ipc.go" }, { text: "match1", durationMs: 120 });
		const t2 = makeTool("read", "c2", { path: "host/overlay_ipc.go" }, { text: "package main", durationMs: 80 });
		const t3 = makeTool("write", "c3", { path: "host/internal/overlayipc/protocol.go" }, { text: "Wrote file", durationMs: 40 });
		const t4 = makeTool("write", "c4", { path: "host/internal/overlayipc/protocol_test.go" }, { text: "Wrote file", durationMs: 30 });
		const t5 = makeTool(
			"edit",
			"c5",
			{ path: "host/internal/overlayipc/overlay_ipc.go" },
			{ text: "Updated", durationMs: 30, diff: "@@ -1,2 +1,3 @@\n-oldLine\n+newLine1\n+newLine2" },
		);
		const t6 = makeTool("powershell", "c6", { command: "go test qiwek-host/internal/overlayipc" }, { text: "ok qiwek-host/internal/overlayipc 4.1s", durationMs: 4100 });
		const conclusion = makeAssistant([{ type: "text", text: "Paket internal/overlayipc selesai dimigrasi." }]);

		for (const c of [user, step1Assistant, t1, t2, t3, t4, t5, t6, conclusion]) {
			chat.addChild(c);
		}
		const originalCount = chat.children.length;
		attachChatContainer(chat);

		const lines = chat.render(92);
		const plain = lines.map(stripAnsi);

		// Raw children array must never be mutated.
		assert.equal(chat.children.length, originalCount, "chatContainer.children stays untouched");

		// Finished turn auto-collapses into a 1-line category summary with [show] and no leading status icon on Progress.
		const collapsedHeaderIdx = plain.findIndex((l) => l.includes("╭─ Progress ·") && l.includes("6 steps") && l.includes("[show]"));
		assert.ok(collapsedHeaderIdx >= 0, `renders collapsed Progress header without status icon: ${plain.join(" | ")}`);
		assert.ok(
			plain.some((l) => l.includes("1 read") && l.includes("1 search") && l.includes("3 edited (+2/-1)") && l.includes("1 command")),
			`collapsed body shows category summary: ${plain.join(" | ")}`,
		);
		assert.ok(plain.some((l) => l.includes("Paket internal/overlayipc selesai dimigrasi.")), "final conclusion renders below collapsed box");

		// Click [show] to expand the Progress box and verify the 3 chronological phases.
		const showCol = plain[collapsedHeaderIdx]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", showCol + 1, collapsedHeaderIdx, 92, lines.length)));
		chat.handleMouse(mouseAt("release", showCol + 1, collapsedHeaderIdx, 92, lines.length));
		const openLines = chat.render(92);
		const openPlain = openLines.map(stripAnsi);

		const headerIdx = openPlain.findIndex((l) => l.includes("╭─ Progress ·") && l.includes("6 steps") && l.includes("[expand all]") && l.includes("[hide]"));
		assert.ok(headerIdx >= 0, "opened Progress box header shows [expand all] and [hide]");

		const exploreIdx = openPlain.findIndex((l) => l.includes("▸") && l.includes("Explored overlay_ipc.go"));
		const editIdx = openPlain.findIndex((l) => l.includes("▸") && l.includes("Created & updated overlayipc files") && l.includes("+2/-1"));
		const testIdx = openPlain.findIndex((l) => l.includes("▸") && l.includes("Verified tests"));
		const conclusionIdx = openPlain.findIndex((l) => l.includes("Paket internal/overlayipc selesai dimigrasi."));

		assert.ok(exploreIdx > headerIdx, "phase 1 (Explore) appears in chronological order");
		assert.ok(editIdx > exploreIdx, "phase 2 (Edit) appears after Explore with diff stats");
		assert.ok(testIdx > editIdx, "phase 3 (Verify) appears after Edit");
		assert.ok(conclusionIdx > testIdx, "final conclusion renders outside below the progress box");

		// Settled phases start collapsed, so individual tool rows are hidden until clicked.
		assert.ok(!openPlain.some((l) => l.includes("protocol_test.go")), "collapsed phase hides child tool rows");

		// Top and bottom borders close cleanly at exact width.
		assert.ok(openPlain[headerIdx]!.startsWith("╭") && openPlain[headerIdx]!.endsWith("╮"), `top border closes cleanly: ${openPlain[headerIdx]}`);
		assert.equal(visibleWidth(openLines[headerIdx]!), 92, "top border fills exact width");
		const bottomIdx = openPlain.findIndex((l) => l.startsWith("╰"));
		assert.ok(bottomIdx > testIdx && openPlain[bottomIdx]!.endsWith("╯"), "bottom border closes cleanly");
		assert.equal(visibleWidth(openLines[bottomIdx]!), 92, "bottom border fills exact width");

		// Every line stays within requested terminal width.
		for (const line of openLines) {
			assert.ok(visibleWidth(line) <= 92, `line exceeds width 92: ${stripAnsi(line)}`);
		}
	});
});

test("uses intermediate assistant narration text as explicit phase label", () => {
	withEnv(() => {
		const a1 = makeAssistant([
			{ type: "text", text: "Checking IPC protocol definitions first:" },
			{ type: "toolCall", id: "n1", name: "read", arguments: { path: "protocol.go" } },
		]);
		const t1 = makeTool("read", "n1", { path: "protocol.go" }, { text: "package ipc", durationMs: 25 });
		const phases = buildPhases([a1 as never, t1 as unknown as ToolLike]);
		assert.equal(phases.length, 1);
		assert.equal(phases[0]!.explicitTitle, true);
		assert.equal(phases[0]!.title, "Checking IPC protocol definitions first");
	});
});

test("clicking phase row, tool [show]/[hide], and header [expand all]/[collapse all] toggles interactively", () => {
	withEnv(() => {
		const chat = new Container();
		const user = new UserMessageComponent("Run workflow");
		const t1 = makeTool("read", "m1", { path: "src/a.ts" }, { text: "line 1\nline 2", durationMs: 20 });
		const t2 = makeTool("edit", "m2", { path: "src/a.ts" }, { text: "edited\ndetail row", durationMs: 35, diff: "-a\n+b" });
		const conclusion = makeAssistant([{ type: "text", text: "Done." }]);
		for (const c of [user, t1, t2, conclusion]) chat.addChild(c);
		attachChatContainer(chat);

		const width = 90;
		let lines = chat.render(width);
		let plain = lines.map(stripAnsi);

		// Finished turn starts auto-collapsed; clicking the summary row opens the box.
		const summaryRow = plain.findIndex((l) => l.includes("1 read") && l.includes("1 edited"));
		assert.ok(summaryRow >= 0, "finished turn starts collapsed with category summary");
		assert.ok(chat.handleMouse(mouseAt("click", 8, summaryRow, width, lines.length)), "clicking summary opens box");
		lines = chat.render(width);
		plain = lines.map(stripAnsi);

		// Press alone on phase row does not toggle (preserves drag-to-select).
		const editPhaseRow = plain.findIndex((l) => l.includes("Updated a.ts"));
		assert.ok(editPhaseRow >= 0);
		assert.equal(chat.handleMouse(mouseAt("press", 8, editPhaseRow, width, lines.length)), undefined);

		// Single left click on phase 2 expands it and reveals tool row with [show].
		const clickPhase = chat.handleMouse(mouseAt("click", 8, editPhaseRow, width, lines.length));
		assert.ok(clickPhase, "phase row click is handled");
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		const toolRow = plain.findIndex((l) => l.includes("edit") && l.includes("[show]"));
		assert.ok(toolRow > editPhaseRow, "expanding phase shows its tool row with [show]");
		assert.equal(t2.expanded, false, "tool detail stays collapsed until [show] is clicked");

		// Pressing [show] opens nested ToolExecutionComponent detail and marks tool expanded.
		const showCol = plain[toolRow]!.indexOf("[show]");
		assert.ok(showCol > 0);
		const pressShow = chat.handleMouse(mouseAt("press", showCol + 1, toolRow, width, lines.length));
		assert.ok(pressShow, "[show] press is handled");
		assert.equal(t2.expanded, true, "opening tool detail expands underlying ToolExecutionComponent");
		// Following release + click are swallowed cleanly.
		chat.handleMouse(mouseAt("release", showCol + 1, toolRow, width, lines.length));
		chat.handleMouse(mouseAt("click", showCol + 1, toolRow, width, lines.length));

		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		const hideRow = plain.findIndex((l) => l.includes("edit") && l.includes("[hide]"));
		assert.ok(hideRow >= 0, "opened tool row switches label to [hide]");
		assert.ok(plain.some((l) => l.includes("detail row")), "nested tool output is rendered inside the box");

		// Pressing [expand all] in header expands all phases and switches to [collapse all].
		const headerRow = plain.findIndex((l) => l.includes("[expand all]"));
		assert.ok(headerRow >= 0);
		const expCol = plain[headerRow]!.indexOf("[expand all]");
		chat.handleMouse(mouseAt("press", expCol + 2, headerRow, width, lines.length));
		chat.handleMouse(mouseAt("release", expCol + 2, headerRow, width, lines.length));
		chat.handleMouse(mouseAt("click", expCol + 2, headerRow, width, lines.length));

		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("[collapse all]")), "header switches to [collapse all]");
		assert.ok(plain.some((l) => l.includes("read") && l.includes("src/a.ts")), "first phase is now expanded too");

		// Pressing [collapse all] collapses every phase and closes nested tool detail.
		const collapseRow = plain.findIndex((l) => l.includes("[collapse all]"));
		const colCol = plain[collapseRow]!.indexOf("[collapse all]");
		chat.handleMouse(mouseAt("press", colCol + 2, collapseRow, width, lines.length));
		chat.handleMouse(mouseAt("release", colCol + 2, collapseRow, width, lines.length));
		chat.handleMouse(mouseAt("click", colCol + 2, collapseRow, width, lines.length));

		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("[expand all]")), "header returns to [expand all]");
		assert.equal(t2.expanded, false, "[collapse all] closes nested tool detail");
		assert.ok(!plain.some((l) => l.includes("detail row")), "collapsed box hides nested detail lines");

		// Pressing [hide] in header collapses the whole Progress box back to its 1-line summary.
		const hideBoxRow = plain.findIndex((l) => l.includes("[hide]"));
		const hideBoxCol = plain[hideBoxRow]!.lastIndexOf("[hide]");
		chat.handleMouse(mouseAt("press", hideBoxCol + 2, hideBoxRow, width, lines.length));
		chat.handleMouse(mouseAt("release", hideBoxCol + 2, hideBoxRow, width, lines.length));
		chat.handleMouse(mouseAt("click", hideBoxCol + 2, hideBoxRow, width, lines.length));

		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("╭─ Progress ·") && l.includes("[show]")), "[hide] collapses box back to [show]");
		assert.ok(plain.some((l) => l.includes("1 read") && l.includes("1 edited")), "[hide] restores category summary row");
	});
});

test("auto-expands running and failed phases, supports Classic mode, Render cache Off, narrow widths, and Ctrl+O", () => {
	withEnv(() => {
		const chat = new Container();
		const tDone = makeTool("read", "s1", { path: "a.ts" }, { text: "ok", durationMs: 10 });
		const tRun = makeTool("bash", "s2", { command: "npm test" }, undefined, true);
		const tErr = makeTool("bash", "s3", { command: "go test ./..." }, { text: "FAIL", isError: true, durationMs: 250 });
		for (const c of [tDone, tRun]) chat.addChild(c);
		attachChatContainer(chat);

		// While tRun is partial, box is auto-open (no status icon on Progress), phase 1 (done) collapses and phase 2 (running) auto-expands.
		let plain = chat.render(84).map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("╭─ Progress ·")), "running Progress title has no leading status icon");
		assert.ok(plain.some((l) => l.includes("▸") && l.includes("Read a.ts")), "finished phase collapses");
		assert.ok(plain.some((l) => l.includes("▾") && l.includes("Verified tests")), "running phase auto-expands");

		// Once all tools finish, the box auto-collapses while keeping `1 failed` visible in the header.
		tRun.updateResult({ content: [{ type: "text", text: "ok" }], isError: false, durationMs: 100 } as never, false);
		chat.addChild(tErr);
		plain = chat.render(84).map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("╭─ Progress ·") && l.includes("1 failed") && l.includes("[show]")), "finished box auto-collapses with 1 failed in header");

		// Narrow width (44 cols) never overflows and keeps closing corners intact.
		const narrow = chat.render(44);
		const narrowPlain = narrow.map(stripAnsi);
		const narrowTop = narrowPlain.find((l) => l.startsWith("╭"));
		assert.ok(narrowTop && narrowTop.endsWith("╮") && visibleWidth(narrowTop) === 44, `narrow top border closes cleanly: ${narrowTop}`);
		for (const line of narrow) {
			assert.ok(visibleWidth(line) <= 44, `narrow line overflows 44 cols: ${stripAnsi(line)}`);
		}

		// Render cache Off still keeps Grouped layout working.
		setRenderCache("Off");
		const offLines = chat.render(84).map(stripAnsi);
		assert.ok(offLines.some((l) => l.includes("Progress")), "Grouped layout works when render cache is Off");
		setRenderCache("On");

		// Ctrl+O sync expands all phases cleanly.
		syncProgressBoxesExpanded(chat.children, true);
		const ctrlOExpanded = chat.render(84).map(stripAnsi);
		assert.ok(ctrlOExpanded.some((l) => l.includes("[collapse all]")), "Ctrl+O expands all phases");

		// Classic mode bypasses grouping completely.
		setToolLayout("Classic");
		assert.equal(activeToolLayout(), "Classic");
		assert.equal(projectTranscriptChildren(chat.children).length, chat.children.length);
		const classicPlain = chat.render(84).map(stripAnsi);
		assert.ok(!classicPlain.some((l) => l.includes("Progress ·")), "Classic mode omits progress box");
	});
});

test("mouse gestures stay reliable across release-before-render, 1px drag drift, chevron press, and external tool collapse", () => {
	withEnv(() => {
		const chat = new Container();
		const t1 = makeTool("read", "g1", { path: "src/[show]-a.ts" }, { text: "alpha\nbeta\ngamma", durationMs: 20 });
		const t2 = makeTool("edit", "g2", { path: "src/b.ts" }, { text: "updated", durationMs: 30, diff: "-x\n+y" });
		for (const c of [t1, t2]) chat.addChild(c);
		attachChatContainer(chat);

		const width = 90;
		let lines = chat.render(width);
		let plain = lines.map(stripAnsi);

		// Open finished box via [show] first.
		const boxShowRow = plain.findIndex((l) => l.includes("[show]"));
		const boxShowCol = plain[boxShowRow]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", boxShowCol + 2, boxShowRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", boxShowCol + 2, boxShowRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);

		// 1. Press [expand all], then drift 1px and release BEFORE any re-render (no synthesized click).
		const expRow = plain.findIndex((l) => l.includes("[expand all]"));
		const expCol = plain[expRow]!.lastIndexOf("[expand all]");
		assert.ok(chat.handleMouse(mouseAt("press", expCol + 2, expRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", expCol + 3, expRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("[collapse all]")), "[expand all] opened all phases");

		// 2. Immediately click phase 1 title text -> must NOT be swallowed by stale press state.
		const p1Row = plain.findIndex((l) => l.includes("Read [show]-a.ts"));
		assert.equal(chat.handleMouse(mouseAt("press", 12, p1Row, width, lines.length)), undefined);
		assert.ok(chat.handleMouse(mouseAt("click", 12, p1Row, width, lines.length)), "phase 1 title click works immediately after [expand all]");
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("▸") && l.includes("Read [show]-a.ts")), "phase 1 collapsed on first click");

		// 3. Press phase 1 chevron (x=2) with 1px drift -> toggles immediately on press.
		const p1Collapsed = plain.findIndex((l) => l.includes("Read [show]-a.ts"));
		assert.ok(chat.handleMouse(mouseAt("press", 2, p1Collapsed, width, lines.length)), "chevron toggles on press");
		chat.handleMouse(mouseAt("release", 3, p1Collapsed, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("▾") && l.includes("Read [show]-a.ts")), "phase 1 reopened via chevron press");

		// 4. Press right-side [show] on a row whose filename contains "[show]".
		const toolRow = plain.findIndex((l) => l.includes("src/[show]-a.ts"));
		const showCol = plain[toolRow]!.lastIndexOf("[show]");
		assert.ok(showCol > plain[toolRow]!.indexOf("[show]"), "lastIndexOf targets the right button, not the filename");
		assert.ok(chat.handleMouse(mouseAt("press", showCol + 1, toolRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", showCol + 1, toolRow, width, lines.length));
		chat.handleMouse(mouseAt("click", showCol + 1, toolRow, width, lines.length));
		assert.equal(t1.expanded, true);
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("[hide]")), "row switched to [hide]");
		assert.ok(plain.some((l) => l.includes("beta")), "nested output rendered");

		// 5. External collapse (e.g. clicking inside nested tool box or Ctrl+O) stays in sync with [show]/[hide].
		t1.setExpanded(false);
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(!plain.some((l) => l.includes("beta")), "detail closes when underlying tool collapses");
		assert.ok(plain.some((l) => l.includes("src/[show]-a.ts") && l.includes("[show]")), "row flips back to [show]");
	});
});

test("long turns (41+ steps with failed phase) stay interactive under render cache", () => {
	withEnv(() => {
		const chat = new Container();
		const tools: ReturnType<typeof makeTool>[] = [];
		for (let i = 0; i < 41; i++) {
			const isErr = i === 20;
			const t = makeTool(
				isErr ? "bash" : "read",
				`long-${i}`,
				isErr ? { command: "node --test test/render-cache.test.ts" } : { path: `src/f${i}.ts` },
				{ text: isErr ? "FAIL line 1\nFAIL line 2" : `content ${i}`, isError: isErr, durationMs: 25 },
			);
			tools.push(t);
			chat.addChild(t);
		}
		attachChatContainer(chat);

		const width = 100;
		let lines = chat.render(width);
		let plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("41 steps") && l.includes("1 failed") && l.includes("[show]")), "renders 41-step failed collapsed header");

		// Open the finished box via [show] to inspect phases (failed phase is auto-expanded inside).
		const openRow = plain.findIndex((l) => l.includes("[show]"));
		const openCol = plain[openRow]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", openCol + 2, openRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", openCol + 2, openRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("▾") && l.includes("Verified tests")), "failed phase auto-expands");

		// 1. Collapse the auto-expanded failed phase.
		const errPhaseRow = plain.findIndex((l) => l.includes("Verified tests"));
		assert.ok(chat.handleMouse(mouseAt("press", 2, errPhaseRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", 2, errPhaseRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("▸") && l.includes("Verified tests")), "failed phase collapses cleanly");

		// 2. Expand all phases on the 41-step box -> caps height with `↓ N more` at bottom.
		const expRow = plain.findIndex((l) => l.includes("[expand all]"));
		const expCol = plain[expRow]!.lastIndexOf("[expand all]");
		assert.ok(chat.handleMouse(mouseAt("press", expCol + 2, expRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", expCol + 2, expRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("[collapse all]")), "[expand all] switches to [collapse all]");
		assert.ok(plain.some((l) => l.includes("src/f0.ts")), "earliest tool row is visible at top");
		assert.ok(plain.some((l) => /↓ \d+ more/.test(l)), "tall expanded box shows ↓ N more on bottom border");

		// 3. Open [show] on tool #0 (far from tail) while visible at top.
		const row0 = plain.findIndex((l) => l.includes("src/f0.ts"));
		const col0 = plain[row0]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", col0 + 2, row0, width, lines.length)));
		chat.handleMouse(mouseAt("release", col0 + 2, row0, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.equal(tools[0]!.expanded, true);
		assert.ok(plain.some((l) => l.includes("content 0")), "tool #0 detail renders inside 41-step box");

		// 4. Scroll down via `↓ N more` until failed tool #20 enters view, then open its [show].
		for (let step = 0; step < 12 && !plain.some((l) => l.includes("node --test")); step++) {
			const downRow = plain.findIndex((l) => /↓ \d+ more/.test(l));
			assert.ok(downRow >= 0, "bottom border carries ↓ N more while scrolling down");
			const downCol = plain[downRow]!.search(/↓ \d+ more/);
			assert.ok(chat.handleMouse(mouseAt("press", downCol + 2, downRow, width, lines.length)));
			chat.handleMouse(mouseAt("release", downCol + 2, downRow, width, lines.length));
			lines = chat.render(width);
			plain = lines.map(stripAnsi);
		}
		assert.ok(plain.some((l) => /↑ \d+ more/.test(l)), "top border carries ↑ N more after scrolling down");
		const row20 = plain.findIndex((l) => l.includes("node --test"));
		assert.ok(row20 >= 0, "failed tool #20 is reachable by scrolling down");
		const col20 = plain[row20]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", col20 + 2, row20, width, lines.length)));
		chat.handleMouse(mouseAt("release", col20 + 2, row20, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.equal(tools[20]!.expanded, true);
		assert.ok(plain.some((l) => l.includes("FAIL line 2")), "failed tool #20 detail renders while tool #0 is open");

		// 5. [collapse all] closes everything cleanly and removes scroll borders.
		const colAllRow = plain.findIndex((l) => l.includes("[collapse all]"));
		const colAllCol = plain[colAllRow]!.lastIndexOf("[collapse all]");
		assert.ok(chat.handleMouse(mouseAt("press", colAllCol + 2, colAllRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", colAllCol + 2, colAllRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("[expand all]")), "[collapse all] returns to [expand all]");
		assert.equal(tools[0]!.expanded, false);
		assert.equal(tools[20]!.expanded, false);
		assert.ok(!plain.some((l) => l.includes("FAIL line 2")), "collapsed box hides detail");
		assert.ok(!plain.some((l) => /[↑↓] \d+ more/.test(l)), "compact collapsed box drops scroll labels");
	});
});

test("tall multi-phase turns cap viewport height with ↑/↓ N more borders and hold-scroll", async () => {
	await withEnvAsync(async () => {
		const chat = new Container();
		// Create 20 distinct phases (alternating read/bash) with a failure at phase #10.
		for (let i = 0; i < 20; i++) {
			const isErr = i === 10;
			const isBash = i % 2 === 1;
			const t = makeTool(
				isBash ? "bash" : "read",
				`mp-${i}`,
				isBash ? { command: `echo step-${i}` } : { path: `dir${i}/file${i}.ts` },
				{ text: isErr ? "boom error" : `ok ${i}`, isError: isErr, durationMs: 20 },
			);
			chat.addChild(t);
		}
		attachChatContainer(chat);

		const width = 96;
		let lines = chat.render(width);
		let plain = lines.map(stripAnsi);

		// Open finished 20-phase box via [show].
		const openRow = plain.findIndex((l) => l.includes("[show]"));
		const openCol = plain[openRow]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", openCol + 2, openRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", openCol + 2, openRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);

		// Height is bounded (leading spacer + top + <=12 body + bottom <= 15 lines).
		assert.ok(lines.length <= 15, `viewport capped tall 20-phase box, got ${lines.length} lines`);
		// Auto-scroll tails the newest row: the bottom is visible and the error stays
		// discoverable through its auto-expanded phase when the user scrolls up.
		assert.ok(plain.some((l) => l.includes("step-19")), "auto-anchor shows the newest phase at the bottom");
		assert.ok(plain.some((l) => /↑ \d+ more/.test(l)), "top border displays ↑ N more");
		assert.ok(!plain.some((l) => /↓ \d+ more/.test(l)), "bottom border has no ↓ N more at the tail");

		// Narrow width with both scroll labels still fits cleanly inside width.
		const narrow = chat.render(44);
		for (const nl of narrow) {
			assert.ok(visibleWidth(nl) <= 44, `narrow scrolled line overflows 44 cols: ${stripAnsi(nl)}`);
		}
		const narrowTop = stripAnsi(narrow[1]!);
		const narrowBot = stripAnsi(narrow[narrow.length - 1]!);
		assert.ok(narrowTop.startsWith("╭") && narrowTop.endsWith("╮"), `narrow top closes: ${narrowTop}`);
		assert.ok(narrowBot.startsWith("╰") && narrowBot.endsWith("╯"), `narrow bot closes: ${narrowBot}`);

		// Re-render at 96 cols and click `↑ N more` repeatedly to reach phase #0.
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		for (let step = 0; step < 8 && !plain.some((l) => l.includes("file0.ts")); step++) {
			const upRow = plain.findIndex((l) => /↑ \d+ more/.test(l));
			assert.ok(upRow >= 0);
			const upCol = plain[upRow]!.search(/↑ \d+ more/);
			assert.ok(chat.handleMouse(mouseAt("press", upCol + 2, upRow, width, lines.length)));
			chat.handleMouse(mouseAt("release", upCol + 2, upRow, width, lines.length));
			lines = chat.render(width);
			plain = lines.map(stripAnsi);
		}
		assert.ok(plain.some((l) => l.includes("file0.ts")), "scrolling up reaches earliest phase #0");
		assert.ok(!plain.some((l) => /↑ \d+ more/.test(l)), "top ↑ N more clears at offset 0");

		// Hold `↓ N more` to auto-scroll across multiple steps until release.
		const downRow = plain.findIndex((l) => /↓ \d+ more/.test(l));
		assert.ok(downRow >= 0);
		const downCol = plain[downRow]!.search(/↓ \d+ more/);
		assert.ok(chat.handleMouse(mouseAt("press", downCol + 2, downRow, width, lines.length)));
		await new Promise((r) => setTimeout(r, 420));
		chat.handleMouse(mouseAt("release", downCol + 2, downRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => /↑ \d+ more/.test(l)), "hold-scroll advanced offset past top");
		assert.ok(!plain.some((l) => l.includes("file0.ts")), "hold-scroll moved past phase #0");
	});
});

test("auto-scroll stays pinned to the newest row across inter-tool gaps after an early error", async () => {
	await withEnvAsync(async () => {
		const chat = new Container();
		// Regression: an early failed tool used to steal the viewport in every inter-tool
		// gap (no running tool), bouncing the user between the first and the last row.
		chat.addChild(makeTool("edit", "gap-err", { path: "core/broken.rs" }, { text: "edit failed", isError: true, durationMs: 5 }));
		chat.addChild(makeTool("edit", "gap-ok", { path: "core/broken.rs" }, { text: "ok", durationMs: 5, diff: "+a\n-b" }));
		// Enough trailing collapsed phases that the error phase sits outside the 12-row viewport.
		for (let i = 0; i < 13; i++) {
			if (i % 2 === 0) {
				chat.addChild(makeTool("read", `gap-r${i}`, { path: `core/file${i}.rs` }, { text: "ok", durationMs: 5 }));
			} else {
				chat.addChild(makeTool("bash", `gap-b${i}`, { command: `echo step-${i}` }, { text: "ok", durationMs: 5 }));
			}
		}
		attachChatContainer(chat);

		const width = 96;
		// Open the box so we can verify viewport auto-scroll behavior across inter-tool gaps.
		let lines = chat.render(width);
		let plain = lines.map(stripAnsi);
		const openRow = plain.findIndex((l) => l.includes("[show]"));
		const openCol = plain[openRow]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", openCol + 2, openRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", openCol + 2, openRow, width, lines.length));

		// Inter-tool gap: nothing running, the turn mid-flight. Auto mode tails the bottom.
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => /↑ \d+ more/.test(l)), "viewport is scrolled, not showing the head");
		assert.ok(plain.some((l) => l.includes("step-11") || l.includes("file12.rs")), "newest rows stay visible in the gap");
		assert.ok(!plain.some((l) => l.includes("✗") && l.includes("broken.rs")), "the early error does not steal the viewport");

		// A running tool must not move the viewport either.
		const running = makeTool("bash", "gap-run", { command: "echo live" });
		chat.addChild(running);
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("echo live")), "running tool visible at the tail");
		assert.ok(!plain.some((l) => /↓ \d+ more/.test(l)), "still pinned to the bottom while running");

		// Completion of the turn keeps the tail pinned as well.
		running.updateResult({ content: [{ type: "text", text: "done" }], isError: false, durationMs: 5 } as never, false);
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("echo live")), "finished last tool stays visible");
		assert.ok(!plain.some((l) => /↓ \d+ more/.test(l)), "still pinned to the bottom after completion");
	});
});

test("keeps assistant text messages outside progress box while wrapping long sub-tool rows and stripping cd cwd", () => {
	withEnv(() => {
		const chat = new Container();
		const longNote =
			"Penyebabnya ketemu. Pesan narasi asisten ini harus tetap tampil di luar Progress box sebagai pesan chat biasa.";
		const longCmd = "cd D:/workspace/Pi/pi-arnative && grep -rn wrapTextWithAnsi lib/features/progress-group.ts test/progress-group.test.ts";
		const a1 = makeAssistant([
			{ type: "text", text: longNote },
			{ type: "toolCall", id: "w1", name: "bash", arguments: { command: longCmd } },
		]);
		const t1 = makeTool("bash", "w1", { command: longCmd }, { text: "match line 1", durationMs: 1200 });
		t1.cwd = "D:\\workspace\\Pi\\pi-arnative";
		chat.addChild(a1);
		chat.addChild(t1);
		attachChatContainer(chat);

		const width = 84;
		// Assistant text renders outside above the Progress box; finished box auto-collapses with category summary.
		let lines = chat.render(width);
		let plain = lines.map(stripAnsi);
		const headerIdx = plain.findIndex((l) => l.includes("╭─ Progress ·"));
		const noteIdx = plain.findIndex((l) => l.includes("Penyebabnya ketemu"));
		assert.ok(noteIdx >= 0 && noteIdx < headerIdx, "assistant text message renders outside above the progress box");
		assert.ok(!plain.slice(headerIdx).some((l) => l.includes("Penyebabnya ketemu")), "progress box does not swallow assistant text");
		assert.ok(plain.some((l) => l.includes("1 command")), "collapsed box shows category summary");
		for (const l of lines) assert.ok(visibleWidth(l) <= width, `collapsed line overflows ${width}: ${stripAnsi(l)}`);

		// Open box via [show], then expand phase: full command title wraps + redundant `cd <cwd> &&` is stripped.
		const boxShowCol = plain[headerIdx]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", boxShowCol + 1, headerIdx, width, lines.length)));
		chat.handleMouse(mouseAt("release", boxShowCol + 1, headerIdx, width, lines.length));
		chat.handleMouse(mouseAt("click", boxShowCol + 1, headerIdx, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(!plain.some((l) => l.includes("· ok")), "run badge omits redundant ok label");

		const phaseRow = plain.findIndex((l) => l.includes("▸"));
		assert.ok(chat.handleMouse(mouseAt("click", 10, phaseRow, width, lines.length)));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("grep -rn wrapTextWithAnsi")), "sub-tool strips redundant cd <cwd> && prefix");
		assert.ok(!plain.some((l) => l.includes("cd D:/workspace/Pi/pi-arnative")), "redundant cd prefix is not rendered");
		for (const l of lines) assert.ok(visibleWidth(l) <= width, `expanded line overflows ${width}: ${stripAnsi(l)}`);

		// Open sub-tool [show]: long command wraps cleanly to [hide] without truncating tail.
		const toolRow = plain.findIndex((l) => l.includes("[show]"));
		const showCol = plain[toolRow]!.lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", showCol + 1, toolRow, width, lines.length)));
		chat.handleMouse(mouseAt("release", showCol + 1, toolRow, width, lines.length));
		lines = chat.render(width);
		plain = lines.map(stripAnsi);
		assert.ok(plain.some((l) => l.includes("[hide]")), "sub-tool switched to [hide]");
		assert.ok(plain.some((l) => l.includes("test/progress-group.test.ts")), "opened sub-tool wraps full command");
		for (const l of lines) assert.ok(visibleWidth(l) <= width, `opened tool line overflows ${width}: ${stripAnsi(l)}`);
	});
});

test("stays open across inter-tool gaps during an active agent run and auto-collapses after the post-agent_end delay", async () => {
	await withEnvAsync(async () => {
		assert.equal(__test.DEFAULT_AUTO_COLLAPSE_DELAY_MS, 3000);
		__test.setAutoCollapseDelayMs(40);
		try {
			let repaints = 0;
			const chat = new Container();
			const t1 = makeTool("read", "delay-1", { path: "src/a.ts" });
			(t1 as unknown as { ui: { requestRender: () => void } }).ui = {
				requestRender: () => {
					repaints += 1;
				},
			};
			chat.addChild(t1);
			attachChatContainer(chat);

			__test.onProgressAgentStart();

			// Tool 1 running -> box is open.
			let plain = chat.render(88).map(stripAnsi);
			assert.ok(plain.some((l) => l.includes("[hide]")), "box opens while tool 1 is running");

			// Tool 1 finishes, agent still active (inter-tool gap) -> box MUST stay open.
			t1.updateResult({ content: [{ type: "text", text: "ok 1" }], isError: false, durationMs: 20 } as never, false);
			plain = chat.render(88).map(stripAnsi);
			assert.ok(plain.some((l) => l.includes("[hide]")), "box stays open in inter-tool gap before agent_end");
			assert.ok(!plain.some((l) => l.includes("╭─ Progress ·") && l.includes("[show]")), "header does not thrash to [show] mid-run");

			// Tool 2 runs and finishes -> box AND latest phase stay expanded (do not snap shut).
			const t2 = makeTool("bash", "delay-2", { command: "echo hi" });
			chat.addChild(t2);
			chat.render(88);
			t2.updateResult({ content: [{ type: "text", text: "hi" }], isError: false, durationMs: 30 } as never, false);
			plain = chat.render(88).map(stripAnsi);
			assert.ok(plain.some((l) => l.includes("[hide]")), "box stays open after tool 2 finishes while agent still active");
			assert.ok(plain.some((l) => l.includes("▾") && l.includes("echo hi")), "latest phase stays expanded after bash finishes");
			assert.ok(plain.some((l) => l.includes("└─") && l.includes("echo hi")), "sub-tool row stays visible until agent_end delay");

			// agent_end schedules delayed collapse -> still open immediately after agent_end.
			const repaintsBeforeEnd = repaints;
			__test.onProgressAgentEnd();
			plain = chat.render(88).map(stripAnsi);
			assert.ok(plain.some((l) => l.includes("[hide]")), "box stays open during post-agent_end delay");
			assert.ok(plain.some((l) => l.includes("└─") && l.includes("echo hi")), "latest phase stays expanded during post-agent_end delay");

			// After delay elapses -> auto-collapses once and requests repaint.
			await new Promise((r) => setTimeout(r, 70));
			assert.ok(repaints > repaintsBeforeEnd, "auto-collapse timer requested a repaint");
			plain = chat.render(88).map(stripAnsi);
			assert.ok(
				plain.some((l) => l.includes("╭─ Progress ·") && l.includes("[show]")),
				"box auto-collapses after post-agent_end delay",
			);

			// Fast tool that finishes before any render frame still opens via tool_execution_start tracking.
			const chatFast = new Container();
			attachChatContainer(chatFast);
			__test.onProgressAgentStart();
			__test.onProgressToolStart("fast-1");
			const fastTool = makeTool("bash", "fast-1", { command: "echo fast" }, { text: "fast", durationMs: 4 });
			chatFast.addChild(fastTool);
			plain = chatFast.render(88).map(stripAnsi);
			assert.ok(plain.some((l) => l.includes("[hide]")), "fast tool box opens even when finished before first frame");
			assert.ok(plain.some((l) => l.includes("└─") && l.includes("echo fast")), "fast tool phase stays expanded");
			__test.onProgressAgentEnd();
			await new Promise((r) => setTimeout(r, 70));
			plain = chatFast.render(88).map(stripAnsi);
			assert.ok(
				plain.some((l) => l.includes("╭─ Progress ·") && l.includes("[show]")),
				"fast tool box auto-collapses after post-agent_end delay",
			);
		} finally {
			__test.onProgressSessionReset();
			__test.setAutoCollapseDelayMs(__test.DEFAULT_AUTO_COLLAPSE_DELAY_MS);
		}
	});
});

test("expanded edit diff inside Progress renders completely while step list stays capped", () => {
	const prevRows = process.stdout.rows;
	Object.defineProperty(process.stdout, "rows", { value: 28, configurable: true });
	try {
		withEnv(() => {
			const chat = new Container();
			attachChatContainer(chat);
			const diffBody = Array.from({ length: 16 }, (_, i) => `+${i + 1} diff line ${i + 1}`);
			const r1 = makeTool("read", "u-1", { path: "SKILL.md" }, { text: "ok", durationMs: 12 });
			const e1 = makeTool("edit", "u-2", { path: "SKILL.md" }, { diff: "+1 a\n-1 b", durationMs: 27 });
			const e2 = makeTool("edit", "u-3", { path: "CHANGELOG.md" }, { diff: diffBody.join("\n"), durationMs: 16 });
			e2.render = () => ["╭─ edit CHANGELOG.md ─╮", ...diffBody.map((l) => `│ ${l} │`), "╰────────────────────╯"];
			chat.addChild(r1);
			chat.addChild(e1);
			chat.addChild(e2);

			// Open box and expand the Updated phase + edit CHANGELOG.md detail.
			let lines = chat.render(96);
			let plain = lines.map(stripAnsi);
			const openRow = plain.findIndex((l) => l.includes("╭─ Progress ·") && l.includes("[show]"));
			assert.ok(openRow >= 0, "collapsed Progress box header has [show]");
			const showCol = plain[openRow]!.lastIndexOf("[show]");
			assert.ok(chat.handleMouse(mouseAt("press", showCol + 2, openRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", showCol + 2, openRow, 96, lines.length));

			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			const editPhaseRow = plain.findIndex((l) => l.includes("Updated 2 files"));
			assert.ok(editPhaseRow >= 0, "Updated 2 files phase is visible");
			assert.ok(chat.handleMouse(mouseAt("press", 4, editPhaseRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", 4, editPhaseRow, 96, lines.length));

			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			const changelogRow = plain.findIndex((l) => l.includes("CHANGELOG.md"));
			assert.ok(changelogRow >= 0, "CHANGELOG.md tool row is visible");
			const changelogShowCol = plain[changelogRow]!.lastIndexOf("[show]");
			assert.ok(chat.handleMouse(mouseAt("press", changelogShowCol + 2, changelogRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", changelogShowCol + 2, changelogRow, 96, lines.length));

			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			assert.ok(!plain.some((l) => /[↑↓] \d+ more/.test(l)), "open edit diff is not clipped by Progress ↑/↓ N more");
			assert.ok(plain.some((l) => l.includes("diff line 1")), "first diff line is visible");
			assert.ok(plain.some((l) => l.includes("diff line 16")), "last diff line is visible");

			// Non-edit tools (e.g. ffgrep) opened via [show] also render completely without Progress clipping.
			const grepLines = Array.from({ length: 14 }, (_, i) => `${i + 1}: match line ${i + 1}`);
			const g1 = makeTool("ffgrep", "u-4", { pattern: "show", path: "test/progress-group.test.ts" }, { text: grepLines.join("\n"), durationMs: 4 });
			g1.render = () => ["╭─ ffgrep /show/ ─╮", ...grepLines.map((l) => `│ ${l} │`), "╰────────────────╯"];
			chat.addChild(g1);
			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			const grepPhaseRow = plain.findLastIndex((l) => l.includes("▸"));
			assert.ok(grepPhaseRow >= 0, "ffgrep phase row is visible");
			assert.ok(chat.handleMouse(mouseAt("press", 4, grepPhaseRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", 4, grepPhaseRow, 96, lines.length));
			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			const grepRow = plain.findIndex((l) => l.includes("ffgrep"));
			assert.ok(grepRow >= 0, "ffgrep tool row is visible");
			const grepShowCol = plain[grepRow]!.lastIndexOf("[show]");
			assert.ok(chat.handleMouse(mouseAt("press", grepShowCol + 2, grepRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", grepShowCol + 2, grepRow, 96, lines.length));
			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			assert.ok(!plain.some((l) => /[↑↓] \d+ more/.test(l)), "open ffgrep detail is not clipped by Progress ↑/↓ N more");
			assert.ok(plain.some((l) => l.includes("1: match line 1")), "first ffgrep result line is visible");
			assert.ok(plain.some((l) => l.includes("14: match line 14")), "last ffgrep result line is visible");

			// Tall Progress box renders a clickable centered bottom-border [hide] that collapses the box.
			const botRow = plain.length - 1;
			assert.ok(plain[botRow]!.includes("[hide]"), "tall Progress box shows bottom-border [hide]");
			const botHideCol = plain[botRow]!.lastIndexOf("[hide]");
			assert.ok(Math.abs(botHideCol - Math.floor((96 - 6) / 2)) <= 1, "tall Progress box centers bottom-border [hide]");
			assert.ok(chat.handleMouse(mouseAt("press", botHideCol + 2, botRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", botHideCol + 2, botRow, 96, lines.length));
			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			assert.ok(
				plain.some((l) => l.includes("╭─ Progress ·") && l.includes("[show]")),
				"clicking bottom-border [hide] collapses tall Progress box",
			);
		});
	} finally {
		Object.defineProperty(process.stdout, "rows", { value: prevRows, configurable: true });
	}
});

test("setEditDiff switches Split and Unified live inside Progress without /reload", () => {
	withEnv(() => {
		const prevDiffMode = activeEditDiff();
		try {
			setEditDiff("Split");
			const chat = new Container();
			attachChatContainer(chat);
			const diffText = "- 10 const a = 1;\n+ 10 const a = 2;";
			const th = { fg: (_c: string, s: string) => s };
			const e1 = makeTool("edit", "live-diff-1", { path: "src/app.ts" }, { diff: diffText, durationMs: 12 });
			e1.render = (w: number) => formatEditDiff(e1.result as { details?: { diff?: string } }, th, Math.max(20, w - 4));
			chat.addChild(e1);

			// Open box, expand Updated phase, and open edit [show].
			let lines = chat.render(96);
			let plain = lines.map(stripAnsi);
			const openRow = plain.findIndex((l) => l.includes("╭─ Progress ·") && l.includes("[show]"));
			const showCol = plain[openRow]!.lastIndexOf("[show]");
			assert.ok(chat.handleMouse(mouseAt("press", showCol + 2, openRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", showCol + 2, openRow, 96, lines.length));

			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			const phaseRow = plain.findIndex((l) => l.includes("Updated"));
			assert.ok(chat.handleMouse(mouseAt("press", 4, phaseRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", 4, phaseRow, 96, lines.length));

			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			const toolRow = plain.findIndex((l) => l.includes("src/app.ts"));
			const toolShowCol = plain[toolRow]!.lastIndexOf("[show]");
			assert.ok(chat.handleMouse(mouseAt("press", toolShowCol + 2, toolRow, 96, lines.length)));
			chat.handleMouse(mouseAt("release", toolShowCol + 2, toolRow, 96, lines.length));

			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			assert.ok(plain.some((l) => l.includes("Before") && l.includes("After")), "initial render uses Split layout");

			// Live switch to Unified without reload or mouse click.
			setEditDiff("Unified");
			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			assert.ok(!plain.some((l) => l.includes("Before") && l.includes("After")), "setEditDiff('Unified') updates Progress live");
			assert.ok(plain.some((l) => l.includes("- 10 const a = 1;")), "Unified diff renders immediately inside Progress");

			// Live switch back to Split without reload.
			setEditDiff("Split");
			lines = chat.render(96);
			plain = lines.map(stripAnsi);
			assert.ok(plain.some((l) => l.includes("Before") && l.includes("After")), "setEditDiff('Split') switches back live");
		} finally {
			setEditDiff(prevDiffMode);
		}
	});
});

test("grouped tool image previews render in a collapsible Images tray below Progress and deduplicate when expanded", () => {
	withEnv(() => {
		const chat = new Container();
		attachChatContainer(chat);
		const kittySeq = "\x1b_Ga=T,f=100,i=7;AAAA\x1b\\";
		const itermSeq = "\x1b[2A\x1b]1337;File=inline=1:BBBB\x07";
		const t1 = makeTool("read", "img-1", { path: "/tmp/shot.png" }, { text: "Read image file [image/png]", durationMs: 8 });
		const t2 = makeTool("take_screenshot", "img-2", {}, { text: "Screenshot captured", durationMs: 14 });
		// Simulate Pi's ToolExecutionComponent on an image-capable terminal (Kitty/iTerm2):
		// updateDisplay() keeps imageComponents populated across setExpanded() while showImages is true.
		let lastObservedMaxWidth: number | undefined;
		const img1 = {
			options: { maxWidthCells: 60 },
			render: () => {
				lastObservedMaxWidth = img1.options.maxWidthCells;
				return [kittySeq, "", ""];
			},
		};
		const img2 = { render: () => ["", "", itermSeq] };
		const syncImages = (tool: ToolExecutionComponent, img: { render: (w: number) => string[] }) => {
			const rec = tool as unknown as {
				showImages: boolean;
				imageComponents: Array<{ render: (w: number) => string[] }>;
				updateDisplay?: () => void;
			};
			rec.showImages = true;
			rec.imageComponents = [img];
			const origUpdate = rec.updateDisplay?.bind(tool);
			rec.updateDisplay = () => {
				origUpdate?.();
				rec.imageComponents = rec.showImages ? [img] : [];
			};
		};
		syncImages(t1, img1);
		t1.render = () =>
			(t1 as unknown as { showImages: boolean }).showImages
				? ["╭─ read /tmp/shot.png ─╮", "│ Read image file      │", "╰──────────────────────╯", "", kittySeq, "", ""]
				: ["╭─ read /tmp/shot.png ─╮", "│ Read image file      │", "╰──────────────────────╯"];
		syncImages(t2, img2);
		t2.render = () =>
			(t2 as unknown as { showImages: boolean }).showImages
				? ["╭─ take_screenshot ─╮", "│ Screenshot ok     │", "╰───────────────────╯", "", "", "", itermSeq]
				: ["╭─ take_screenshot ─╮", "│ Screenshot ok     │", "╰───────────────────╯"];
		chat.addChild(t1);
		chat.addChild(t2);

		// 1. By default the Images tray below Progress is collapsed: mirrors Progress header (Images · 2 images · 22ms [show]).
		let lines = chat.render(96);
		let botIdx = lines.findIndex((l) => stripAnsi(l).startsWith("╰") && stripAnsi(l).endsWith("╯"));
		const trayHeaderRow = lines.findIndex((l) => stripAnsi(l).includes("╭─ Images · 2 images · 22ms") && stripAnsi(l).includes("[show]"));
		assert.ok(botIdx > 0, "collapsed Progress box renders bottom border");
		assert.ok(trayHeaderRow > botIdx, "Images tray renders below Progress frame with count and duration");
		assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 0, "kitty image stays hidden while Images tray is collapsed");
		assert.equal(lines.filter((l) => l.includes(itermSeq)).length, 0, "iTerm2 image stays hidden while Images tray is collapsed");

		// 2. Clicking [show] on the Images tray expands both images at natural width inside continuous side borders with Progress-style rows.
		const trayShowCol = stripAnsi(lines[trayHeaderRow]!).lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", trayShowCol + 2, trayHeaderRow, 96, lines.length)));
		chat.handleMouse(mouseAt("release", trayShowCol + 2, trayHeaderRow, 96, lines.length));

		lines = chat.render(96);
		botIdx = lines.findIndex((l) => stripAnsi(l).startsWith("╰") && stripAnsi(l).endsWith("╯"));
		const expandedTrayTop = lines.findIndex((l) => stripAnsi(l).includes("╭─ Images · 2 images · 22ms") && stripAnsi(l).includes("[hide]"));
		assert.ok(expandedTrayTop > botIdx, "Images tray header switches to [hide]");
		assert.equal(lastObservedMaxWidth, 60, "Images tray respects Pi's own Image width setting without overriding maxWidthCells");
		assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 1, "kitty image renders once when Images tray is open");
		assert.equal(lines.filter((l) => l.includes(itermSeq)).length, 1, "iTerm2 image renders once when Images tray is open");
		const kittyRow = lines.findIndex((l) => l.includes(kittySeq));
		assert.ok(kittyRow > botIdx, "kitty image renders below Progress frame");
		assert.ok(lines[kittyRow]!.includes("│") && lines[kittyRow]!.endsWith("│"), "kitty image row keeps continuous left and right box borders");
		// Every non-image row inside the expanded Images tray keeps full-width left & right borders.
		for (let r = expandedTrayTop + 1; r < lines.length - 1; r++) {
			const p = stripAnsi(lines[r]!);
			assert.ok(p.startsWith("│"), `Images tray row ${r} starts with left border`);
			if (!lines[r]!.includes(itermSeq)) {
				assert.ok(p.endsWith("│"), `Images tray row ${r} ends with right border`);
			}
		}

		// 2b. Clicking the per-image row (`▾ ✓ read ... 8ms · [hide]`) collapses/re-opens that single image independently.
		const item1Row = lines.findIndex((l) => stripAnsi(l).includes("✓ read") && stripAnsi(l).includes("8ms · [hide]"));
		assert.ok(item1Row > expandedTrayTop, "image item 1 renders Progress-style row with status, duration, and [hide]");
		chat.handleMouse(mouseAt("press", 10, item1Row, 96, lines.length));
		chat.handleMouse(mouseAt("release", 10, item1Row, 96, lines.length));
		assert.ok(chat.handleMouse(mouseAt("click", 10, item1Row, 96, lines.length)));
		lines = chat.render(96);
		assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 0, "clicking item 1 row hides only image 1");
		assert.equal(lines.filter((l) => l.includes(itermSeq)).length, 1, "image 2 stays visible when image 1 is hidden");
		assert.ok(stripAnsi(lines[item1Row]!).includes("8ms · [show]"), "collapsed item 1 row flips hint to [show] while keeping duration");
		// Re-open item 1 via its [show] button.
		const item1ShowCol = stripAnsi(lines[item1Row]!).lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", item1ShowCol + 2, item1Row, 96, lines.length)));
		chat.handleMouse(mouseAt("release", item1ShowCol + 2, item1Row, 96, lines.length));
		lines = chat.render(96);
		assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 1, "clicking item 1 [show] restores image 1");

		// 3. Expand Progress box -> expand phase -> open tool [show]: images stay in the tray below botLine and do not duplicate inside boxRow.
		const openRow = lines.findIndex((l) => stripAnsi(l).includes("╭─ Progress ·") && stripAnsi(l).includes("[show]"));
		const openCol = stripAnsi(lines[openRow]!).lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", openCol + 2, openRow, 96, lines.length)));
		chat.handleMouse(mouseAt("release", openCol + 2, openRow, 96, lines.length));

		lines = chat.render(96);
		const phaseRow = lines.findIndex((l) => stripAnsi(l).includes("shot.png") || stripAnsi(l).includes("Explored") || stripAnsi(l).includes("Read"));
		assert.ok(phaseRow >= 0);
		assert.ok(chat.handleMouse(mouseAt("press", 4, phaseRow, 96, lines.length)));
		chat.handleMouse(mouseAt("release", 4, phaseRow, 96, lines.length));

		lines = chat.render(96);
		const toolRow = lines.findIndex((l) => stripAnsi(l).includes("shot.png") && stripAnsi(l).includes("[show]"));
		assert.ok(toolRow >= 0);
		const toolShowCol = stripAnsi(lines[toolRow]!).lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", toolShowCol + 2, toolRow, 96, lines.length)));
		chat.handleMouse(mouseAt("release", toolShowCol + 2, toolRow, 96, lines.length));

		lines = chat.render(96);
		botIdx = lines.findIndex((l) => stripAnsi(l).startsWith("╰") && stripAnsi(l).endsWith("╯"));
		assert.ok(lines.some((l) => stripAnsi(l).includes("Read image file")), "expanded tool text detail renders inside Progress");
		assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 1, "kitty image does not duplicate inside boxRow when [show] is open");
		assert.ok(lines.findIndex((l) => l.includes(kittySeq)) > botIdx, "kitty image remains outside Progress frame");

		// 4. Turning showImages off invalidates cache and removes image rows on next render.
		t1.setShowImages(false);
		lines = chat.render(96);
		assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 0, "turning showImages off removes kitty image on next render");
		assert.ok(lines.some((l) => stripAnsi(l).includes("╭─ Images · 1 image · 14ms")), "Images header updates count and duration when t1 hides images");

		// 5. Clicking [hide] collapses the Images tray again, and Ctrl+O collapse also closes an open Images tray.
		const trayHideRow = lines.findIndex((l) => stripAnsi(l).includes("╭─ Images · 1 image · 14ms") && stripAnsi(l).includes("[hide]"));
		const trayHideCol = stripAnsi(lines[trayHideRow]!).lastIndexOf("[hide]");
		assert.ok(chat.handleMouse(mouseAt("press", trayHideCol + 2, trayHideRow, 96, lines.length)));
		chat.handleMouse(mouseAt("release", trayHideCol + 2, trayHideRow, 96, lines.length));
		lines = chat.render(96);
		assert.equal(lines.filter((l) => l.includes(itermSeq)).length, 0, "clicking [hide] collapses Images tray");

		// Re-open Images tray and verify Ctrl+O collapse (`syncProgressBoxesExpanded(..., false)`) closes it.
		const reopenRow = lines.findIndex((l) => stripAnsi(l).includes("╭─ Images · 1 image · 14ms") && stripAnsi(l).includes("[show]"));
		const reopenCol = stripAnsi(lines[reopenRow]!).lastIndexOf("[show]");
		assert.ok(chat.handleMouse(mouseAt("press", reopenCol + 2, reopenRow, 96, lines.length)));
		chat.handleMouse(mouseAt("release", reopenCol + 2, reopenRow, 96, lines.length));
		lines = chat.render(96);
		assert.equal(lines.filter((l) => l.includes(itermSeq)).length, 1, "Images tray re-opens via [show]");
		syncProgressBoxesExpanded(chat.children, false);
		lines = chat.render(96);
		assert.equal(lines.filter((l) => l.includes(itermSeq)).length, 0, "Ctrl+O collapse closes open Images tray");
	});
});

test("Images tray auto-opens during active agent turn and auto-collapses after agent_end delay", async () => {
	await withEnvAsync(async () => {
		__test.setAutoCollapseDelayMs(40);
		try {
			const chat = new Container();
			attachChatContainer(chat);
			const kittySeq = "\x1b_Ga=T,f=100,i=9;CCCC\x1b\\";
			const t1 = makeTool("read", "img-auto-1", { path: "/tmp/live.png" });
			const rec = t1 as unknown as {
				showImages: boolean;
				imageComponents: Array<{ render: (w: number) => string[] }>;
				updateDisplay?: () => void;
			};
			rec.showImages = true;
			const origUpdate = rec.updateDisplay?.bind(t1);
			rec.updateDisplay = () => {
				origUpdate?.();
				rec.imageComponents = t1.result && rec.showImages ? [{ render: () => [kittySeq, ""] }] : [];
			};
			chat.addChild(t1);

			__test.onProgressAgentStart();
			chat.render(96);

			// Tool finishes mid-run with an image -> Images tray auto-opens while turn is active.
			t1.updateResult({ content: [{ type: "text", text: "Read image" }], isError: false, durationMs: 12 } as never, false);
			let lines = chat.render(96);
			assert.ok(lines.some((l) => stripAnsi(l).includes("╭─ Images · 1 image · 12ms") && stripAnsi(l).includes("[hide]")), "Images tray auto-opens during active turn");
			assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 1, "image renders while turn is active");

			// agent_end -> stays open briefly, then auto-collapses with Progress after delay.
			__test.onProgressAgentEnd();
			lines = chat.render(96);
			assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 1, "Images tray stays open during post-agent_end grace delay");

			await new Promise((r) => setTimeout(r, 70));
			lines = chat.render(96);
			assert.ok(lines.some((l) => stripAnsi(l).includes("╭─ Images · 1 image · 12ms") && stripAnsi(l).includes("[show]")), "Images tray auto-collapses after agent_end delay");
			assert.equal(lines.filter((l) => l.includes(kittySeq)).length, 0, "image hides after auto-collapse");
		} finally {
			__test.setAutoCollapseDelayMs(__test.DEFAULT_AUTO_COLLAPSE_DELAY_MS);
			__test.onProgressSessionReset();
		}
	});
});

