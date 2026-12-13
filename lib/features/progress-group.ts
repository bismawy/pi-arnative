/**
 * ADE-style chronological phase progress box for tool-heavy turns.
 *
 * Projects contiguous tool-execution turns (intermediate assistant messages with tool calls +
 * their ToolExecutionComponents) into a single virtual TurnProgressBoxComponent at render time
 * without mutating `chatContainer.children`. The final conclusion AssistantMessageComponent
 * always renders normally below the progress box.
 */
import { basename, dirname, relative } from "node:path";
import {
	AssistantMessageComponent,
	InteractiveMode,
	ToolExecutionComponent,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getActiveTheme, softOf, stripAnsi } from "../ansi.ts";
import { boxRow, createHoldRepeat, inSpans, type BoxTheme, type HoldRepeat, type TextSpan } from "../box.ts";
import { chatboxPrimaryPaint } from "../chatbox.ts";
import { patchOnce } from "../patch.ts";
import { TOOL_LAYOUT_KEY, choiceSetting } from "../preset-store.ts";
import { activeEditDiff, expandedBoxBodyLimit, fmtMs, getToolTiming, isImageLine, shortPath, spinIcon, tallBoxBottomHideThreshold, type EditDiffMode } from "./tools.ts";

export type ToolLayoutMode = "Grouped" | "Classic";
export const TOOL_LAYOUT_CHOICES: readonly ToolLayoutMode[] = ["Grouped", "Classic"];

const toolLayoutSetting = choiceSetting(TOOL_LAYOUT_KEY, TOOL_LAYOUT_CHOICES, "Grouped");
const layoutListeners = new Set<() => void>();

export const activeToolLayout = (): ToolLayoutMode => toolLayoutSetting.get();

export function onToolLayoutChange(fn: () => void): void {
	layoutListeners.add(fn);
}

export function setToolLayout(mode: ToolLayoutMode): void {
	toolLayoutSetting.set(mode);
	for (const fn of layoutListeners) fn();
}

export type PhaseCategory = "explore" | "edit" | "run" | "other";

export interface ImageComponentLike {
	render: (width: number) => readonly string[];
	pngData?: string;
}

export interface ToolLike {
	toolName?: string;
	toolCallId?: string;
	args?: Record<string, unknown>;
	expanded?: boolean;
	isPartial?: boolean;
	hideComponent?: boolean;
	showImages?: boolean;
	imageWidthCells?: number;
	imageComponents?: readonly ImageComponentLike[];
	cwd?: string;
	result?: {
		content?: Array<{ type?: string; text?: string }>;
		details?: Record<string, unknown>;
		isError?: boolean;
		durationMs?: number;
	};
	ui?: { requestRender?: () => void };
	setExpanded?: (expanded: boolean) => void;
	render: (width: number) => readonly string[];
	handleMouse?: (event: unknown) => unknown;
	invalidate?: () => void;
}

export interface AssistantLike {
	hasToolCalls?: boolean;
	isStreaming?: boolean;
	lastMessage?: {
		content?: Array<{ type?: string; text?: string; thinking?: string }>;
	};
}

export interface ProgressPhase {
	title: string;
	/** Additional narration lines after `title`, shown when the phase is expanded. */
	narrationLines?: string[];
	explicitTitle: boolean;
	category: PhaseCategory;
	tools: ToolLike[];
	running: boolean;
	hasError: boolean;
	errorCount: number;
	durationMs: number;
	added: number;
	removed: number;
}

export interface TurnBoxState {
	/** Explicit user overrides per phase index. */
	phaseOverrides: Map<number, boolean>;
	/** Explicit user overrides for nested tool detail previews. */
	detailOpen: WeakMap<object, boolean>;
	/** Explicit user override for whole-box open/collapsed state; undefined auto-opens while running and collapses after agent_end delay. */
	boxExpanded?: boolean;
	/** Explicit user override for the image tray below the Progress box; defaults to collapsed (false). */
	imagesExpanded?: boolean;
	/** Per-image open/collapsed overrides inside the expanded Images tray (keyed by index; defaults to open when tray opens). */
	imageItemOverrides?: Map<number, boolean>;
	/** Holds the box open across inter-tool gaps until the whole agent run ends and its auto-collapse delay elapses. */
	autoHoldOpen?: boolean;
	/** Header [expand all] / [collapse all] override. */
	allOverride?: boolean;
	/** Manual viewport scroll offset into logical body lines; null/undefined auto-anchors. */
	scrollOffset?: number | null;
	/** Monotonic version bumped on every local interaction for render-cache invalidation. */
	interactionVersion: number;
}

interface HitPhaseRow {
	row: number;
	phaseIndex: number;
}

interface HitToolRow {
	row: number;
	tool: ToolLike;
	hintSpans: TextSpan[];
}

interface HitDetailRegion {
	startRow: number;
	endRow: number;
	rowOffset: number;
	indentCols: number;
	width: number;
	tool: ToolLike;
}

interface ImageTrayEntry {
	tool: ToolLike;
	name: string;
	target: string;
	label: string;
	durationMs: number;
	isError: boolean;
	component: ImageComponentLike;
}

interface HitImageItemRow {
	row: number;
	imageIndex: number;
	hintSpans: TextSpan[];
}

interface RenderedHitMap {
	width: number;
	maxBody: number;
	boxExpanded: boolean;
	summaryRow: number | null;
	headerBoxToggleSpans: TextSpan[];
	headerToggleSpans: TextSpan[];
	imagesToggleSpans: TextSpan[];
	imagesRow: number | null;
	imagesExpanded: boolean;
	imageItems: HitImageItemRow[];
	scrollUpSpans: TextSpan[];
	scrollDownSpans: TextSpan[];
	scrollOffset: number;
	maxOffset: number;
	scrollStep: number;
	allExpanded: boolean;
	phases: HitPhaseRow[];
	tools: HitToolRow[];
	details: HitDetailRegion[];
}

interface ProgressMouseEvent {
	type: string;
	button?: string;
	x: number;
	y: number;
	width: number;
	height: number;
	screenX: number;
	screenY: number;
	clickCount?: number;
}

function forwardMouseEvent(component: ToolLike, event: ProgressMouseEvent): unknown {
	const result = component.handleMouse?.(event) as Record<string, unknown> | undefined;
	if (!result) return undefined;
	if ("target" in result) return result;
	if (!result.handled && !result.capture && !result.focus) return undefined;
	return {
		...result,
		handled: true,
		...(result.focus ? { focusTarget: component } : {}),
		target: {
			component,
			originX: event.screenX - event.x,
			originY: event.screenY - event.y,
			width: event.width,
			height: event.height,
		},
	};
}

const EXPAND_ALL_LABEL = "[expand all]";
const COLLAPSE_ALL_LABEL = "[collapse all]";
const SHOW_LABEL = "[show]";
const HIDE_LABEL = "[hide]";

const EXPLORE_TOOLS = new Set([
	"read",
	"grep",
	"ffgrep",
	"find",
	"fffind",
	"ls",
	"lsp_diagnostics",
	"web_search",
	"fetch_content",
	"get_search_content",
	"source_check",
	"memory_read",
	"memory_search",
	"memory_status",
]);

const EDIT_TOOLS = new Set([
	"edit",
	"write",
	"lsp_fix",
	"memory_write",
	"memory_forget",
	"memory_restore",
	"scratchpad",
	"todo",
]);

const RUN_TOOLS = new Set(["bash", "powershell", "codemode", "mcpScript"]);

/** Classify a tool name into a chronological ADE phase category. */
export function classifyTool(toolName: string | undefined): PhaseCategory {
	const name = (toolName ?? "").toLowerCase();
	if (EXPLORE_TOOLS.has(name)) return "explore";
	if (EDIT_TOOLS.has(name)) return "edit";
	if (RUN_TOOLS.has(name)) return "run";
	if (/(search|find|grep|read|list|get_|inspect|describe|status|query|fetch)/.test(name)) return "explore";
	if (/(edit|write|create|update|delete|remove|patch|fix|save)/.test(name)) return "edit";
	if (/(bash|shell|exec|run|powershell|terminal|eval|script)/.test(name)) return "run";
	return "other";
}

function isToolComponent(child: unknown): child is ToolLike {
	if (!child || typeof child !== "object") return false;
	if (child instanceof ToolExecutionComponent) return true;
	// Support lightweight test doubles with explicit marker.
	return (child as Record<symbol, unknown>)[TEST_TOOL_MARKER] === true;
}

function isIntermediateAssistant(child: unknown): child is AssistantLike {
	if (!child || typeof child !== "object") return false;
	if (child instanceof AssistantMessageComponent) {
		return Boolean((child as unknown as AssistantLike).hasToolCalls);
	}
	return (
		(child as Record<symbol, unknown>)[TEST_ASSISTANT_MARKER] === true &&
		Boolean((child as AssistantLike).hasToolCalls)
	);
}

function hasAssistantText(assistant: AssistantLike): boolean {
	const blocks = assistant.lastMessage?.content;
	if (!Array.isArray(blocks)) return false;
	return blocks.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim().length > 0);
}

/** True for silent (tool-call / thinking only) intermediate assistant messages that belong inside a progress box. */
function isSilentIntermediateAssistant(child: unknown): child is AssistantLike {
	return isIntermediateAssistant(child) && !hasAssistantText(child);
}

const TEST_TOOL_MARKER = Symbol.for("pi-arnative.testTool");
const TEST_ASSISTANT_MARKER = Symbol.for("pi-arnative.testAssistant");
const PROGRESS_BOX_MARKER = Symbol.for("pi-arnative.turnProgressBox");

export function isProgressBox(child: unknown): child is TurnProgressBoxComponent {
	return Boolean(child && typeof child === "object" && (child as Record<symbol, unknown>)[PROGRESS_BOX_MARKER] === true);
}

function cleanNarrationLine(line: string): string {
	return line
		.replace(/^#{1,6}\s+/, "")
		.replace(/^[-*•]\s+/, "")
		.replace(/^\d+\.\s+/, "")
		.replace(/\*\*(.*?)\*\*/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/[:：]\s*$/, "")
		.trim();
}

/** Extract all non-empty cleaned narration lines from an intermediate assistant message. */
function extractNarrationLines(assistant: AssistantLike): string[] {
	const blocks = assistant.lastMessage?.content;
	if (!Array.isArray(blocks)) return [];
	const out: string[] = [];
	for (const block of blocks) {
		if (block?.type !== "text" || typeof block.text !== "string") continue;
		for (const raw of block.text.split(/\r?\n/)) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			const cleaned = cleanNarrationLine(trimmed);
			if (cleaned) out.push(cleaned);
		}
	}
	return out;
}

/** Extract a concise single-line phase title from an intermediate assistant message's text content. */
export function extractNarration(assistant: AssistantLike): string {
	return extractNarrationLines(assistant)[0] ?? "";
}

const DIFF_STATS_CACHE = new WeakMap<object, { diff: string | undefined; added: number; removed: number }>();

/** Count added and removed lines in a unified diff string from `edit` tool details. */
export function countDiffStats(tool: ToolLike): { added: number; removed: number } {
	const diff = (tool.result?.details as { diff?: unknown } | undefined)?.diff;
	const diffStr = typeof diff === "string" && diff ? diff : undefined;
	const cached = DIFF_STATS_CACHE.get(tool);
	if (cached && cached.diff === diffStr) return { added: cached.added, removed: cached.removed };
	if (!diffStr) {
		DIFF_STATS_CACHE.set(tool, { diff: undefined, added: 0, removed: 0 });
		return { added: 0, removed: 0 };
	}
	let added = 0;
	let removed = 0;
	for (const line of diffStr.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
		else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
	}
	DIFF_STATS_CACHE.set(tool, { diff: diffStr, added, removed });
	return { added, removed };
}

function durationMsOf(tool: ToolLike): number {
	if (tool.isPartial) return 0;
	const raw = tool.result?.durationMs ?? getToolTiming(tool.toolCallId);
	return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function rawPathOf(tool: ToolLike): string {
	const a = tool.args;
	if (!a) return "";
	const p = a.path ?? a.file_path ?? a.filePath ?? a.file;
	return typeof p === "string" ? p.trim() : "";
}

function displayPath(p: string, cwd?: string): string {
	if (!p) return "";
	const norm = p.replace(/\\/g, "/");
	if (cwd) {
		const rel = relative(cwd, p).replace(/\\/g, "/");
		if (rel && !rel.startsWith("..") && !rel.startsWith("/")) return rel;
	}
	return shortPath(norm);
}

function sharedFolder(paths: readonly string[]): string {
	const dirs = paths
		.map((p) => {
			const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
			const d = dirname(norm);
			return d && d !== "." && d !== "/" ? basename(d) : "";
		})
		.filter(Boolean);
	if (dirs.length < 2) return "";
	const first = dirs[0]!;
	return dirs.every((d) => d === first) ? first : "";
}

function commandOf(tool: ToolLike): string {
	const a = tool.args;
	if (!a) return "";
	if (typeof a.command === "string") return a.command.trim();
	if (typeof a.code === "string") return a.code.trim();
	return "";
}

function summaryArgOf(tool: ToolLike): string {
	const a = tool.args;
	if (!a) return "";
	return typeof a.toolSummary === "string" ? a.toolSummary.trim() : "";
}

function friendlyToolName(name: string | undefined): string {
	const n = name ?? "tool";
	if (n === "powershell") return "PS>";
	if (n === "web_search") return "search";
	if (n === "fetch_content") return "fetch";
	if (n === "get_search_content") return "get_content";
	return n;
}

function normalizeDir(dir: string): string {
	return dir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Collapse whitespace and strip a redundant leading `cd <cwd> && ` prefix. */
function cleanCommand(cmd: string, cwd?: string): string {
	const flat = cmd.replace(/\s+/g, " ").trim();
	if (!flat || !cwd) return flat;
	const match = flat.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(.+)$/);
	if (!match) return flat;
	const targetDir = match[1] ?? match[2] ?? match[3] ?? "";
	if (normalizeDir(targetDir) === normalizeDir(cwd)) return match[4]!.trim();
	return flat;
}

function targetLabelOf(tool: ToolLike): string {
	const name = (tool.toolName ?? "").toLowerCase();
	const a = tool.args ?? {};
	const p = rawPathOf(tool);
	if (name === "read" || name === "edit" || name === "write" || name === "ls") {
		return displayPath(p, tool.cwd) || ".";
	}
	if (name === "grep" || name === "ffgrep") {
		const pat = typeof a.pattern === "string" ? a.pattern.trim() : "";
		const scope = p ? ` in ${displayPath(p, tool.cwd)}` : "";
		return pat ? `"${pat}"${scope}` : displayPath(p, tool.cwd);
	}
	if (name === "find" || name === "fffind") {
		const pat = typeof a.pattern === "string" ? a.pattern.trim() : "";
		const scope = p ? displayPath(p, tool.cwd) : "";
		return [pat, scope].filter(Boolean).join(" · ");
	}
	if (name === "bash" || name === "powershell") {
		const cmd = cleanCommand(commandOf(tool), tool.cwd);
		return cmd || summaryArgOf(tool);
	}
	if (name === "codemode" || name === "mcpscript") {
		const sum = summaryArgOf(tool);
		if (sum) return sum;
		const first = commandOf(tool)
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find((l) => l && !l.startsWith("//"));
		return first ? first.replace(/\s+/g, " ").trim() : "script";
	}
	if (name === "web_search") {
		const q = typeof a.query === "string" ? a.query : Array.isArray(a.queries) ? String(a.queries[0] ?? "") : "";
		return q.trim();
	}
	if (name === "fetch_content") {
		const u = typeof a.url === "string" ? a.url : Array.isArray(a.urls) ? String(a.urls[0] ?? "") : "";
		return u.trim();
	}
	for (const key of ["toolSummary", "tool", "path", "query", "pattern", "action", "subject", "url"]) {
		const v = a[key];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return "";
}

/** Generate a descriptive heuristic phase title when the agent did not narrate the step. */
function heuristicPhaseTitle(category: PhaseCategory, tools: readonly ToolLike[]): string {
	const paths = tools.map(rawPathOf).filter(Boolean);
	const uniqueFiles = [...new Set(paths.map((p) => basename(p.replace(/\\/g, "/"))))].filter(Boolean);
	const names = tools.map((t) => (t.toolName ?? "").toLowerCase());

	if (category === "explore") {
		if (names.every((n) => n === "web_search" || n === "fetch_content" || n === "get_search_content" || n === "source_check")) {
			const firstQ = targetLabelOf(tools[0]!).replace(/\s+/g, " ").trim();
			return firstQ ? `Researched ${firstQ}` : "Researched web sources";
		}
		if (names.every((n) => n === "grep" || n === "ffgrep") && tools.length === 1) {
			const pat = typeof tools[0]?.args?.pattern === "string" ? tools[0].args.pattern.replace(/\s+/g, " ").trim() : "";
			return pat ? `Searched for "${pat}"` : "Searched codebase";
		}
		if (uniqueFiles.length === 1) {
			const verb = names.every((n) => n === "read") ? "Read" : "Explored";
			return `${verb} ${uniqueFiles[0]}`;
		}
		const folder = sharedFolder(paths);
		if (folder) return `Explored ${folder} files`;
		if (uniqueFiles.length > 1) return `Explored ${uniqueFiles[0]} +${uniqueFiles.length - 1}`;
		return tools.length === 1 ? `Inspected ${targetLabelOf(tools[0]!) || "workspace"}` : "Explored workspace";
	}

	if (category === "edit") {
		if (names.every((n) => n === "todo" || n === "scratchpad")) return "Updated task plan";
		if (names.every((n) => n.startsWith("memory_"))) return "Updated memory";
		const hasWrite = names.some((n) => n === "write");
		const hasEdit = names.some((n) => n === "edit" || n === "lsp_fix");
		const verb = hasWrite && hasEdit ? "Created & updated" : hasWrite ? "Created" : "Updated";
		if (uniqueFiles.length === 1) return `${verb} ${uniqueFiles[0]}`;
		const folder = sharedFolder(paths);
		if (folder) return `${verb} ${folder} files`;
		if (uniqueFiles.length > 1) return `${verb} ${uniqueFiles.length} files`;
		return `${verb} ${tools.length} ${tools.length === 1 ? "item" : "items"}`;
	}

	if (category === "run") {
		if (tools.length === 1) {
			const cmd = commandOf(tools[0]!);
			const sum = summaryArgOf(tools[0]!);
			if (/\b(go\s+test|npm\s+test|bun\s+test|pytest|vitest|jest|cargo\s+test|node\s+--test)\b/i.test(cmd)) {
				return "Verified tests";
			}
			if (/\b(npm\s+run\s+build|tsc\b|cargo\s+build|go\s+build|vite\s+build)\b/i.test(cmd)) {
				return "Built project";
			}
			const gitMatch = cmd.match(/\bgit\s+(status|diff|log|branch|switch|checkout|commit|push|pull)\b/i);
			if (gitMatch) return `Ran git ${gitMatch[1]!.toLowerCase()}`;
			if (sum) return sum;
			const clean = cleanCommand(cmd, tools[0]!.cwd);
			if (clean) return `Ran ${clean}`;
		}
		const allTests = tools.every((t) =>
			/\b(go\s+test|npm\s+test|bun\s+test|pytest|vitest|jest|cargo\s+test|node\s+--test)\b/i.test(commandOf(t)),
		);
		if (allTests) return "Verified tests";
		return `Ran ${tools.length} commands`;
	}

	if (tools.length === 1) {
		const sum = summaryArgOf(tools[0]!);
		return sum || `Used ${friendlyToolName(tools[0]!.toolName)}`;
	}
	return `Completed ${tools.length} tool actions`;
}

/** Group a turn's intermediate assistant messages and tool calls into chronological phases. */
export function buildPhases(items: readonly (AssistantLike | ToolLike)[]): ProgressPhase[] {
	interface DraftPhase {
		title: string;
		narrationLines?: string[];
		explicitTitle: boolean;
		category: PhaseCategory;
		tools: ToolLike[];
		batchOwner?: AssistantLike;
	}

	const drafts: DraftPhase[] = [];
	let lastAssistant: AssistantLike | undefined;
	let pendingNarration: string[] | undefined;

	for (const item of items) {
		if (isIntermediateAssistant(item)) {
			lastAssistant = item;
			const lines = extractNarrationLines(item);
			if (lines.length > 0) pendingNarration = lines;
			continue;
		}
		if (!isToolComponent(item) || item.hideComponent) continue;

		const cat = classifyTool(item.toolName);
		const prev = drafts[drafts.length - 1];
		if (pendingNarration) {
			drafts.push({
				title: pendingNarration[0]!,
				narrationLines: pendingNarration.length > 1 ? pendingNarration.slice(1) : undefined,
				explicitTitle: true,
				category: cat,
				tools: [item],
				batchOwner: lastAssistant,
			});
			pendingNarration = undefined;
		} else if (
			prev &&
			((prev.explicitTitle && prev.batchOwner !== undefined && prev.batchOwner === lastAssistant) ||
				(!prev.explicitTitle && prev.category === cat))
		) {
			prev.tools.push(item);
		} else {
			drafts.push({
				title: "",
				explicitTitle: false,
				category: cat,
				tools: [item],
				batchOwner: lastAssistant,
			});
		}
	}

	return drafts.map((d) => {
		let running = false;
		let errorCount = 0;
		let durationMs = 0;
		let added = 0;
		let removed = 0;
		for (const tool of d.tools) {
			if (tool.isPartial || !tool.result) running = true;
			if (tool.result?.isError) errorCount += 1;
			durationMs += durationMsOf(tool);
			const stat = countDiffStats(tool);
			added += stat.added;
			removed += stat.removed;
		}
		return {
			title: d.explicitTitle ? d.title : heuristicPhaseTitle(d.category, d.tools),
			...(d.narrationLines ? { narrationLines: d.narrationLines } : {}),
			explicitTitle: d.explicitTitle,
			category: d.category,
			tools: d.tools,
			running,
			hasError: errorCount > 0,
			errorCount,
			durationMs,
			added,
			removed,
		};
	});
}

function formatPhaseBadge(phase: ProgressPhase, th: BoxTheme | null): string {
	const fg = (color: string, s: string) => (th ? th.fg(color, s) : s);
	const parts: string[] = [];

	if (phase.category === "explore") {
		let searches = 0;
		let reads = 0;
		let other = 0;
		for (const t of phase.tools) {
			const n = (t.toolName ?? "").toLowerCase();
			if (n === "read") reads += 1;
			else if (n.includes("grep") || n.includes("find") || n.includes("search") || n === "ls") searches += 1;
			else other += 1;
		}
		if (searches) parts.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
		if (reads) parts.push(`${reads} ${reads === 1 ? "read" : "reads"}`);
		if (other) parts.push(`${other} ${other === 1 ? "step" : "steps"}`);
	} else if (phase.category === "edit") {
		const files = new Set(phase.tools.map(rawPathOf).filter(Boolean));
		const count = files.size || phase.tools.length;
		const unit = files.size ? (count === 1 ? "file" : "files") : count === 1 ? "change" : "changes";
		parts.push(`${count} ${unit}`);
		if (phase.added > 0 || phase.removed > 0) {
			parts.push(`${fg("toolDiffAdded", `+${phase.added}`)}${fg("dim", "/")}${fg("toolDiffRemoved", `-${phase.removed}`)}`);
		}
	} else if (phase.category === "run") {
		const n = phase.tools.length;
		parts.push(`${n} ${n === 1 ? "command" : "commands"}`);
		if (phase.running) parts.push(fg("warning", "running"));
		else if (phase.hasError) parts.push(fg("error", `${phase.errorCount} failed`));
	} else {
		const n = phase.tools.length;
		parts.push(`${n} ${n === 1 ? "step" : "steps"}`);
	}

	if (phase.category !== "run" && phase.hasError) {
		parts.push(fg("error", `${phase.errorCount} failed`));
	}
	if (parts.length === 0) return "";
	const sep = phase.category === "explore" ? ", " : " · ";
	return `${fg("dim", "(")}${parts.map((p) => (p.includes("\x1b[") ? p : fg("dim", p))).join(fg("dim", sep))}${fg("dim", ")")}`;
}

/** One-line category recap shown inside a collapsed completed Progress box. */
export function formatCollapsedSummary(phases: readonly ProgressPhase[], th: BoxTheme | null): string {
	const fg = (color: string, s: string) => (th ? th.fg(color, s) : s);
	const dim = (s: string) => fg("dim", s);
	const soft = softOf(th);

	let reads = 0;
	let searches = 0;
	const editedFiles = new Set<string>();
	let editToolCount = 0;
	let added = 0;
	let removed = 0;
	let commands = 0;
	let other = 0;

	for (const phase of phases) {
		if (phase.category === "explore") {
			for (const t of phase.tools) {
				const n = (t.toolName ?? "").toLowerCase();
				if (n === "read") reads += 1;
				else searches += 1;
			}
		} else if (phase.category === "edit") {
			for (const t of phase.tools) {
				const p = rawPathOf(t);
				if (p) editedFiles.add(p);
				editToolCount += 1;
			}
			added += phase.added;
			removed += phase.removed;
		} else if (phase.category === "run") {
			commands += phase.tools.length;
		} else {
			other += phase.tools.length;
		}
	}

	const parts: string[] = [];
	if (reads > 0) parts.push(soft(`${reads} read`));
	if (searches > 0) parts.push(soft(`${searches} ${searches === 1 ? "search" : "searches"}`));
	const editedCount = editedFiles.size || editToolCount;
	if (editedCount > 0) {
		const diff =
			added > 0 || removed > 0
				? ` ${dim("(")}${fg("toolDiffAdded", `+${added}`)}${dim("/")}${fg("toolDiffRemoved", `-${removed}`)}${dim(")")}`
				: "";
		parts.push(`${soft(`${editedCount} edited`)}${diff}`);
	}
	if (commands > 0) parts.push(soft(`${commands} ${commands === 1 ? "command" : "commands"}`));
	if (other > 0) parts.push(soft(`${other} ${other === 1 ? "tool" : "tools"}`));

	return parts.join(dim(" · "));
}

function renderTopBorder(
	width: number,
	leftStyled: string,
	centerStyled: string,
	rightStyled: string,
	dim: (s: string) => string,
): string {
	if (width < 6) return dim("╭" + "─".repeat(Math.max(0, width - 2)) + "╮");
	const rightPart = rightStyled ? ` ${rightStyled} ` : "";
	const rightW = visibleWidth(rightPart);
	const centerPart = centerStyled ? ` ${centerStyled} ` : "";
	const centerW = visibleWidth(centerPart);

	// Place `↑ N more` centered in the top border (matching chatbox) when room allows.
	if (centerW > 0 && width >= 8 + rightW + centerW + 4) {
		const maxLeft = Math.max(4, width - 8 - rightW - centerW);
		const fittedLeft = truncateToWidth(leftStyled, maxLeft, "…");
		const leftW = visibleWidth(fittedLeft);
		const minStart = 4 + leftW + 1;
		const maxStart = width - 2 - rightW - 1 - centerW;
		const centerStart = Math.max(minStart, Math.min(maxStart, Math.floor((width - centerW) / 2)));
		const fill1 = Math.max(1, centerStart - (4 + leftW));
		const fill2 = Math.max(1, width - 2 - rightW - (centerStart + centerW));
		const raw = `${dim("╭─")} ${fittedLeft} ${dim("─".repeat(fill1))}${centerPart}${dim("─".repeat(fill2))}${rightPart}${dim("─╮")}`;
		return truncateToWidth(raw, width, "");
	}

	// Fixed columns: `╭─ ` (3) + ` ` (1) + at least 1 fill `─` (1) + rightPart + `─╮` (2) = 7 + rightW.
	const maxLeft = Math.max(4, width - 7 - rightW);
	const fittedLeft = truncateToWidth(leftStyled, maxLeft, "…");
	const leftW = visibleWidth(fittedLeft);
	const fillCount = Math.max(1, width - 6 - leftW - rightW);
	const raw = `${dim("╭─")} ${fittedLeft} ${dim("─".repeat(fillCount))}${rightPart}${dim("─╮")}`;
	return truncateToWidth(raw, width, "");
}

function renderBottomBorder(
	width: number,
	dim: (s: string) => string,
	centerStyled = "",
): string {
	const plain = dim(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
	if (width < 6 || !centerStyled) return plain;
	const inner = width - 2;
	const labelW = visibleWidth(centerStyled);
	if (inner < labelW + 4) return plain;
	const totalDashes = inner - (labelW + 2);
	const leftDashes = Math.floor(totalDashes / 2);
	const rightDashes = totalDashes - leftDashes;
	return `${dim(`╰${"─".repeat(leftDashes)} `)}${centerStyled}${dim(` ${"─".repeat(rightDashes)}╯`)}`;
}

function frameRowExact(content: string, dim: (s: string) => string): string {
	return `${dim("│")} ${content} ${dim("│")}`;
}

function padBetween(left: string, right: string, inner: number): string {
	const rightW = visibleWidth(right);
	if (rightW === 0) {
		const fitted = truncateToWidth(left, inner, "…");
		const pad = Math.max(0, inner - visibleWidth(fitted));
		return pad > 0 ? `${fitted}${" ".repeat(pad)}` : fitted;
	}
	const minGap = inner - rightW >= 10 ? 2 : 1;
	const avail = Math.max(4, inner - rightW - minGap);
	const fittedLeft = truncateToWidth(left, avail, "…");
	const gap = Math.max(minGap, inner - visibleWidth(fittedLeft) - rightW);
	return `${fittedLeft}${" ".repeat(gap)}${right}`;
}

/** Right-most clickable span for a button label (`[show]`, `[hide]`, `[expand all]`, `[collapse all]`),
 *  padded by 1 cell on each side so near-edge clicks never miss and tool args containing the
 *  same text never steal the hitbox. */
function buttonSpan(line: string, row: number, label: string, maxCol: number): TextSpan[] {
	if (!label) return [];
	const plain = stripAnsi(line);
	const at = plain.lastIndexOf(label);
	if (at < 0) return [];
	const start = visibleWidth(plain.slice(0, at));
	const end = start + visibleWidth(label) - 1;
	return [{ row, start: Math.max(0, start - 1), end: Math.min(maxCol, end + 1) }];
}

export class TurnProgressBoxComponent {
	readonly [PROGRESS_BOX_MARKER] = true;
	private items: (AssistantLike | ToolLike)[] = [];
	private readonly state: TurnBoxState;
	private lastHitMap: RenderedHitMap | null = null;
	/** True between a press-handled toggle and its matching release. */
	private pressConsumed = false;
	/** True right after a press-handled release so a synchronous trailing click is ignored. */
	private suppressNextClick = false;
	private scrollHold: HoldRepeat | null = null;
	private scrollHoldActive = false;
	private requestRender?: () => void;
	private detailRenderCache = new WeakMap<
		object,
		{ width: number; result: unknown; expanded: boolean; editDiff: EditDiffMode; showImages: boolean; lines: string[] }
	>();
	private frameCache: {
		width: number;
		maxBody: number;
		bottomHideThreshold: number;
		editDiff: EditDiffMode;
		theme: unknown;
		spin: string;
		interactionVersion: number;
		scrollOffset: number | null | undefined;
		autoHoldOpen: boolean;
		itemsSig: number;
		lines: string[];
	} | null = null;

	constructor(state: TurnBoxState) {
		this.state = state;
	}

	private stopScrollHold(): void {
		this.scrollHold?.stop();
		this.scrollHold = null;
		this.scrollHoldActive = false;
	}

	private startScrollHold(dir: -1 | 1): void {
		this.stopScrollHold();
		const hold = createHoldRepeat();
		this.scrollHold = hold;
		this.scrollHoldActive = true;
		hold.start(() => {
			const hit = this.lastHitMap;
			if (!hit || hit.maxOffset <= 0) {
				this.scrollHoldActive = false;
				return false;
			}
			const cur = this.state.scrollOffset ?? hit.scrollOffset;
			const next = Math.max(0, Math.min(hit.maxOffset, cur + dir * Math.max(1, hit.scrollStep)));
			if (next === cur) {
				this.scrollHoldActive = false;
				return false;
			}
			this.state.scrollOffset = next;
			this.bumpAndRequestRender();
			return true;
		});
	}

	update(items: (AssistantLike | ToolLike)[], requestRender?: () => void): void {
		this.items = items;
		if (requestRender) this.requestRender = requestRender;
		if (agentTurnActive && this.hasLiveRunTool() && this.state.boxExpanded === undefined) {
			if (!this.state.autoHoldOpen) {
				this.state.autoHoldOpen = true;
				this.state.interactionVersion += 1;
			}
			liveRunBoxes.add(this);
			cancelAutoCollapse(this);
		}
	}

	private hasLiveRunTool(): boolean {
		for (const item of this.items) {
			if (!isToolComponent(item) || item.hideComponent) continue;
			if (item.isPartial || !item.result) return true;
			if (item.toolCallId && liveRunToolCallIds.has(item.toolCallId)) return true;
		}
		return false;
	}

	scheduleAutoCollapse(delayMs: number): void {
		cancelAutoCollapse(this);
		if (this.state.boxExpanded !== undefined || !this.state.autoHoldOpen) return;
		const finish = () => {
			pendingCollapseTimers.delete(this);
			if (agentTurnActive && this.hasLiveRunTool()) return;
			this.state.autoHoldOpen = false;
			if (this.state.boxExpanded === undefined) {
				this.bumpAndRequestRender();
			}
		};
		if (delayMs <= 0) {
			finish();
			return;
		}
		const timer = setTimeout(finish, delayMs);
		timer.unref?.();
		pendingCollapseTimers.set(this, timer);
	}

	getItems(): readonly (AssistantLike | ToolLike)[] {
		return this.items;
	}

	getInteractionVersion(): number {
		return this.state.interactionVersion;
	}

	isDynamic(): boolean {
		if (this.scrollHoldActive) return true;
		for (const item of this.items) {
			if (isToolComponent(item)) {
				if (item.isPartial || !item.result) return true;
			}
			if (isIntermediateAssistant(item) && item.isStreaming) return true;
		}
		return false;
	}

	/** Current box viewport scroll offset so render-cache detects scroll ticks. */
	getScrollSignature(): number {
		return this.state.scrollOffset == null ? -1 : this.state.scrollOffset | 0;
	}

	invalidate(): void {
		this.frameCache = null;
		// Keep lastHitMap intact until the next render replaces it; mouse events can arrive
		// between invalidate/requestRender and the throttled frame paint.
	}

	private computeItemsSig(): number {
		let sig = 0x811c9dc5 | 0;
		sig = Math.imul(sig ^ this.items.length, 0x01000193) | 0;
		for (let i = 0; i < this.items.length; i++) {
			const item = this.items[i]!;
			if (isToolComponent(item)) {
				const imgs = Array.isArray(item.imageComponents) ? item.imageComponents : undefined;
				const imgCount = imgs ? imgs.length : 0;
				const flags =
					(item.isPartial ? 1 : 0) |
					(item.result ? 2 : 0) |
					(item.result?.isError ? 4 : 0) |
					(this.isDetailOpen(item) ? 8 : 0) |
					(item.hideComponent ? 16 : 0) |
					(item.showImages ? 32 : 0);
				const dur = Math.trunc(durationMsOf(item));
				const contentLen = Array.isArray(item.result?.content) ? item.result.content.length : 0;
				sig = Math.imul(sig ^ flags, 0x01000193) | 0;
				sig = Math.imul(sig ^ dur, 0x01000193) | 0;
				sig = Math.imul(sig ^ contentLen, 0x01000193) | 0;
				sig = Math.imul(sig ^ imgCount, 0x01000193) | 0;
				if (typeof item.imageWidthCells === "number") {
					sig = Math.imul(sig ^ (item.imageWidthCells | 0), 0x01000193) | 0;
				}
				if (imgs) {
					for (let k = 0; k < imgs.length; k++) {
						sig = Math.imul(sig ^ (imgs[k]?.pngData ? 1 : 0), 0x01000193) | 0;
					}
				}
			} else if (isIntermediateAssistant(item)) {
				sig = Math.imul(sig ^ (item.isStreaming ? 3 : 1), 0x01000193) | 0;
			}
		}
		return sig;
	}

	private isPhaseExpanded(phase: ProgressPhase, index: number, totalPhases: number): boolean {
		if (this.state.phaseOverrides.has(index)) return this.state.phaseOverrides.get(index)!;
		if (this.state.allOverride !== undefined) return this.state.allOverride;
		if (phase.running || phase.hasError) return true;
		// Keep the latest phase open across inter-tool gaps and the post-agent_end grace delay
		// so finished steps do not snap shut before the whole box collapses.
		if (Boolean(this.state.autoHoldOpen) && index === totalPhases - 1) return true;
		if (phase.tools.some((t) => this.isDetailOpen(t))) return true;
		return false;
	}

	private isDetailOpen(tool: ToolLike): boolean {
		// Real ToolExecutionComponents own `expanded`, so reading it keeps parent [show]/[hide],
		// nested tool [hide]/body clicks, and Ctrl+O in lockstep. Fallback map is only for mocks
		// without `setExpanded`.
		if (typeof tool.setExpanded === "function") return Boolean(tool.expanded);
		if (this.state.detailOpen.has(tool)) return Boolean(this.state.detailOpen.get(tool));
		return Boolean(tool.expanded);
	}

	private setDetailOpen(tool: ToolLike, open: boolean): void {
		this.state.detailOpen.set(tool, open);
		tool.setExpanded?.(open);
	}

	private bumpAndRequestRender(): void {
		this.state.interactionVersion += 1;
		this.requestRender?.();
		for (const item of this.items) {
			if (isToolComponent(item) && item.ui?.requestRender) {
				item.ui.requestRender();
				break;
			}
		}
	}

	/** Collect grouped tools' Pi inline image components with compact source metadata. */
	private collectImages(): ImageTrayEntry[] {
		const out: ImageTrayEntry[] = [];
		for (const item of this.items) {
			if (!isToolComponent(item) || item.hideComponent) continue;
			const imgs = item.imageComponents;
			if (!Array.isArray(imgs) || imgs.length === 0) continue;
			const name = friendlyToolName(item.toolName);
			const target = targetLabelOf(item);
			const label = target ? `${name} ${target}` : name;
			const durationMs = durationMsOf(item);
			const isError = Boolean(item.result?.isError);
			for (const img of imgs) {
				if (!img || typeof img.render !== "function") continue;
				out.push({ tool: item, name, target, label, durationMs, isError, component: img });
			}
		}
		return out;
	}

	/** Render a dedicated collapsible `Images · N · <dur>` tray below the Progress frame.
	 *  Structure mirrors Progress (`▸/▾ ✓ tool target   dur · [show]/[hide]`) with continuous
	 *  side borders, letting Pi's own `Image width` setting control image sizing.
	 *  Auto-opens during active agent turns (`autoOpen`) and collapses after `agent_end`
	 *  unless the user explicitly toggled `[show]`/`[hide]`. */
	private renderImageTray(
		width: number,
		startRow: number,
		th: BoxTheme | undefined,
		autoOpen: boolean,
	): { lines: string[]; row: number | null; toggleSpans: TextSpan[]; expanded: boolean; items: HitImageItemRow[] } {
		const entries = this.collectImages();
		if (entries.length === 0) {
			return { lines: [], row: null, toggleSpans: [], expanded: false, items: [] };
		}
		const expanded = this.state.imagesExpanded ?? autoOpen;
		const fg = (color: string, text: string) => (th ? th.fg(color, text) : text);
		const dim = (text: string) => fg("dim", text);
		const soft = softOf(th);
		const bold = (text: string) => (th?.bold ? th.bold(text) : text);
		const inner = Math.max(0, width - 4);
		const countText = `${entries.length} ${entries.length === 1 ? "image" : "images"}`;
		const seenTools = new Set<ToolLike>();
		let totalMs = 0;
		for (const e of entries) {
			if (seenTools.has(e.tool)) continue;
			seenTools.add(e.tool);
			totalMs += e.durationMs;
		}
		const headerMeta = [fg("muted", countText), totalMs > 0 ? dim(fmtMs(totalMs)) : ""].filter(Boolean).join(dim(" · "));
		const leftTitle = `${fg("accent", bold("Images"))}${dim(" · ")}${headerMeta}`;
		const labelText = expanded ? HIDE_LABEL : SHOW_LABEL;
		const topLine = renderTopBorder(width, leftTitle, "", dim(labelText), dim);
		const lines: string[] = [topLine];
		const headerRow = startRow;
		const toggleSpans = buttonSpan(topLine, headerRow, labelText, width - 1);

		if (!expanded) {
			const uniqueLabels: string[] = [];
			for (const e of entries) {
				if (!uniqueLabels.includes(e.label)) uniqueLabels.push(e.label);
			}
			const preview = uniqueLabels.slice(0, 3).join(", ") + (uniqueLabels.length > 3 ? ` +${uniqueLabels.length - 3}` : "");
			const summaryLine = frameRowExact(padBetween(soft(preview), "", inner), dim);
			const botLine = renderBottomBorder(width, dim);
			lines.push(summaryLine, botLine);
			return { lines, row: startRow + 1, toggleSpans, expanded: false, items: [] };
		}

		const items: HitImageItemRow[] = [];
		const imgWidth = Math.max(8, inner);
		const emptyBorderRow = `${dim("│")} ${" ".repeat(inner)} ${dim("│")}`;
		for (let idx = 0; idx < entries.length; idx++) {
			const entry = entries[idx]!;
			const itemOpen = this.state.imageItemOverrides?.get(idx) ?? true;
			const arrow = itemOpen ? fg("accent", "▾") : dim("▸");
			const statusIcon = entry.isError ? fg("error", "✗") : fg("success", "✓");
			const itemHint = itemOpen ? HIDE_LABEL : SHOW_LABEL;
			const itemDur = fmtMs(entry.durationMs || undefined);
			const itemRight = dim([itemDur, itemHint].filter(Boolean).join(" · "));
			const itemRowIndex = startRow + lines.length;
			const targetStyled = entry.target ? ` ${soft(entry.target)}` : "";
			const itemLeft = `${arrow} ${statusIcon} ${fg("accent", entry.name)}${targetStyled}`;
			const itemLine = frameRowExact(padBetween(itemLeft, itemRight, inner), dim);
			lines.push(itemLine);
			items.push({
				row: itemRowIndex,
				imageIndex: idx,
				hintSpans: buttonSpan(itemLine, itemRowIndex, itemHint, width - 1),
			});

			if (!itemOpen) continue;
			const rendered = entry.component.render(imgWidth);
			for (const imgLine of rendered) {
				if (isImageLine(imgLine)) {
					// Preserve Kitty/iTerm2 escape sequences verbatim (no truncateToWidth),
					// while keeping left/right box borders continuous around the image.
					// Kitty C=1 does not move the cursor, so move to the right border column via CHA.
					if (imgLine.includes("\x1b_G")) {
						lines.push(`${dim("│")} ${imgLine}\x1b[${width}G${dim("│")}`);
					} else {
						lines.push(`${dim("│")} ${imgLine}`);
					}
				} else if (stripAnsi(imgLine).trim() === "") {
					lines.push(emptyBorderRow);
				} else {
					lines.push(boxRow(imgLine, width, dim));
				}
			}
			if (idx < entries.length - 1) lines.push(emptyBorderRow);
		}
		lines.push(renderBottomBorder(width, dim));
		return { lines, row: headerRow, toggleSpans, expanded: true, items };
	}

	render(width: number): string[] {
		if (width < 8) return [];
		const th = getActiveTheme<BoxTheme>();
		const maxBody = expandedBoxBodyLimit();
		const bottomHideThreshold = tallBoxBottomHideThreshold();
		const editDiff = activeEditDiff();
		const spin = spinIcon();
		const itemsSig = this.computeItemsSig();
		const autoHoldOpen = Boolean(this.state.autoHoldOpen);
		const fc = this.frameCache;
		if (
			fc &&
			fc.width === width &&
			fc.maxBody === maxBody &&
			fc.bottomHideThreshold === bottomHideThreshold &&
			fc.editDiff === editDiff &&
			fc.theme === th &&
			fc.spin === spin &&
			fc.interactionVersion === this.state.interactionVersion &&
			fc.scrollOffset === this.state.scrollOffset &&
			fc.autoHoldOpen === autoHoldOpen &&
			fc.itemsSig === itemsSig
		) {
			return fc.lines;
		}
		const fg = (color: string, s: string) => (th ? th.fg(color, s) : s);
		const bold = th?.bold?.bind(th) ?? ((s: string) => s);
		const dim = (s: string) => fg("dim", s);
		const soft = softOf(th);
		const inner = Math.max(8, width - 4);

		const phases = buildPhases(this.items);
		if (phases.length === 0) return [];

		let totalTools = 0;
		let totalMs = 0;
		let totalErrors = 0;
		let anyRunning = false;
		for (const p of phases) {
			totalTools += p.tools.length;
			totalMs += p.durationMs;
			totalErrors += p.errorCount;
			if (p.running) anyRunning = true;
		}

		if (anyRunning && agentTurnActive && this.state.boxExpanded === undefined) {
			this.state.autoHoldOpen = true;
			liveRunBoxes.add(this);
			cancelAutoCollapse(this);
		}
		const expandedFlags = phases.map((p, i) => this.isPhaseExpanded(p, i, phases.length));
		const allExpanded = expandedFlags.every(Boolean);
		const autoOpen = anyRunning || Boolean(this.state.autoHoldOpen);
		const boxExpanded = this.state.boxExpanded ?? autoOpen;

		const stepCount = `${totalTools} ${totalTools === 1 ? "step" : "steps"}`;
		const headerMeta = [
			fg("muted", stepCount),
			totalMs > 0 ? dim(fmtMs(totalMs)) : "",
			totalErrors > 0 ? fg("error", `${totalErrors} failed`) : "",
		]
			.filter(Boolean)
			.join(dim(" · "));
		const headerLeft = `${fg("accent", bold("Progress"))}${dim(" · ")}${headerMeta}`;

		if (!boxExpanded) {
			this.stopScrollHold();
			const topLine = renderTopBorder(width, headerLeft, "", dim(SHOW_LABEL), dim);
			const summaryLine = frameRowExact(padBetween(formatCollapsedSummary(phases, th), "", inner), dim);
			const botLine = renderBottomBorder(width, dim);
			const lines: string[] = ["", topLine, summaryLine, botLine];
			const imageTray = this.renderImageTray(width, lines.length, th, autoOpen);
			if (imageTray.lines.length > 0) lines.push(...imageTray.lines);
			this.lastHitMap = {
				width,
				maxBody,
				boxExpanded: false,
				summaryRow: 2,
				headerBoxToggleSpans: buttonSpan(topLine, 1, SHOW_LABEL, width - 1),
				headerToggleSpans: [],
				imagesToggleSpans: imageTray.toggleSpans,
				imagesRow: imageTray.row,
				imagesExpanded: imageTray.expanded,
				imageItems: imageTray.items,
				scrollUpSpans: [],
				scrollDownSpans: [],
				scrollOffset: 0,
				maxOffset: 0,
				scrollStep: Math.max(1, Math.floor(maxBody / 2)),
				allExpanded,
				phases: [],
				tools: [],
				details: [],
			};
			this.frameCache = {
				width,
				maxBody,
				bottomHideThreshold,
				editDiff,
				theme: th,
				spin,
				interactionVersion: this.state.interactionVersion,
				scrollOffset: this.state.scrollOffset,
				autoHoldOpen: Boolean(this.state.autoHoldOpen),
				itemsSig,
				lines,
			};
			return lines;
		}

		const toggleText = allExpanded ? COLLAPSE_ALL_LABEL : EXPAND_ALL_LABEL;
		const showAllToggle = width >= 56;
		const headerRight = showAllToggle ? `${dim(toggleText)}${dim(" · ")}${dim(HIDE_LABEL)}` : dim(HIDE_LABEL);

		const bodyLines: string[] = [];
		const logicalPhases: Array<{ bodyRow: number; phaseIndex: number }> = [];
		const logicalTools: Array<{ bodyRow: number; tool: ToolLike; hintLabel: string }> = [];
		const logicalDetails: Array<{
			startBodyRow: number;
			endBodyRow: number;
			rowOffset: number;
			indentCols: number;
			width: number;
			tool: ToolLike;
		}> = [];

		const maxDurW = phases.reduce((m, p) => (p.durationMs > 0 ? Math.max(m, fmtMs(p.durationMs).length) : m), 0);

		for (let i = 0; i < phases.length; i++) {
			const phase = phases[i]!;
			const expanded = expandedFlags[i]!;
			const arrow = expanded ? fg("accent", "▾") : dim("▸");
			const statusIcon = phase.running
				? fg("warning", spinIcon())
				: phase.hasError
					? fg("error", "✗")
					: fg("success", "✓");
			const styleTitle = (s: string) => (phase.hasError ? fg("error", s) : fg("text", s));
			const badge = width >= 54 ? formatPhaseBadge(phase, th) : "";
			const durText = phase.durationMs > 0 ? dim(fmtMs(phase.durationMs).padStart(maxDurW)) : "";

			const rightMain = [badge, durText].filter(Boolean).join("  ");
			if (!expanded) {
				const leftMain = `${arrow} ${statusIcon} ${styleTitle(phase.title)}`;
				const phaseBodyRow = bodyLines.length;
				bodyLines.push(frameRowExact(padBetween(leftMain, rightMain, inner), dim));
				logicalPhases.push({ bodyRow: phaseBodyRow, phaseIndex: i });
				continue;
			}

			const rightW = visibleWidth(rightMain);
			const prefix = `${arrow} ${statusIcon} `;
			const prefixW = visibleWidth(prefix);
			const minGap = rightW > 0 && inner - rightW >= 10 ? 2 : rightW > 0 ? 1 : 0;
			const firstAvail = Math.max(8, inner - prefixW - rightW - minGap);
			const contIndent = " ".repeat(prefixW);
			const contAvail = Math.max(8, inner - prefixW);
			const wrappedTitle = wrapTextWithAnsi(styleTitle(phase.title), firstAvail);
			const firstLine = wrappedTitle[0] ?? "";
			const firstRow = bodyLines.length;
			bodyLines.push(frameRowExact(padBetween(`${prefix}${firstLine}`, rightMain, inner), dim));
			logicalPhases.push({ bodyRow: firstRow, phaseIndex: i });
			for (let w = 1; w < wrappedTitle.length; w++) {
				const contRow = bodyLines.length;
				bodyLines.push(boxRow(`${contIndent}${wrappedTitle[w]}`, width, dim));
				logicalPhases.push({ bodyRow: contRow, phaseIndex: i });
			}
			if (phase.narrationLines) {
				for (const extra of phase.narrationLines) {
					for (const wl of wrapTextWithAnsi(soft(extra), contAvail)) {
						const extraRow = bodyLines.length;
						bodyLines.push(boxRow(`${contIndent}${wl}`, width, dim));
						logicalPhases.push({ bodyRow: extraRow, phaseIndex: i });
					}
				}
			}

			for (let j = 0; j < phase.tools.length; j++) {
				const tool = phase.tools[j]!;
				const isLast = j === phase.tools.length - 1;
				const branch = dim(isLast ? "  └─" : "  ├─");
				const toolRunning = Boolean(tool.isPartial || !tool.result);
				const toolErr = Boolean(tool.result?.isError);
				const toolIcon = toolRunning
					? fg("warning", spinIcon())
					: toolErr
						? fg("error", "✗")
						: fg("success", "✓");
				const nameText = fg("accent", friendlyToolName(tool.toolName));
				const target = targetLabelOf(tool);
				const targetStyled = target ? ` ${soft(target)}` : "";
				const stat = countDiffStats(tool);
				const statText =
					stat.added > 0 || stat.removed > 0
						? `  ${fg("toolDiffAdded", `+${stat.added}`)}${dim("/")}${fg("toolDiffRemoved", `-${stat.removed}`)}`
						: "";
				const detailOpen = this.isDetailOpen(tool);
				const dur = fmtMs(durationMsOf(tool) || undefined);
				const hintLabel = detailOpen ? HIDE_LABEL : SHOW_LABEL;
				const rightParts = [dur, hintLabel].filter(Boolean).join(" · ");
				const toolRight = dim(rightParts);
				const detailIndent = isLast ? "      " : "  │   ";

				if (!detailOpen) {
					const toolLeft = `${branch} ${toolIcon} ${nameText}${targetStyled}${statText}`;
					const toolBodyRow = bodyLines.length;
					bodyLines.push(frameRowExact(padBetween(toolLeft, toolRight, inner), dim));
					logicalTools.push({ bodyRow: toolBodyRow, tool, hintLabel });
					continue;
				}

				const toolPrefix = `${branch} ${toolIcon} `;
				const toolPrefixW = visibleWidth(toolPrefix);
				const toolRightW = visibleWidth(toolRight);
				const toolMinGap = toolRightW > 0 && inner - toolRightW >= 10 ? 2 : toolRightW > 0 ? 1 : 0;
				const toolFirstAvail = Math.max(8, inner - toolPrefixW - toolRightW - toolMinGap);
				const wrappedTool = wrapTextWithAnsi(`${nameText}${targetStyled}${statText}`, toolFirstAvail);
				const toolFirstRow = bodyLines.length;
				bodyLines.push(frameRowExact(padBetween(`${toolPrefix}${wrappedTool[0] ?? ""}`, toolRight, inner), dim));
				logicalTools.push({ bodyRow: toolFirstRow, tool, hintLabel });
				for (let w = 1; w < wrappedTool.length; w++) {
					const contRow = bodyLines.length;
					bodyLines.push(boxRow(`${dim(detailIndent)}${wrappedTool[w]}`, width, dim));
					logicalTools.push({ bodyRow: contRow, tool, hintLabel: "" });
				}

				const indentCols = 2 + visibleWidth(detailIndent); // `│ ` + detailIndent
				const detailWidth = Math.max(16, width - indentCols - 2);
				const cachedDetail = !toolRunning ? this.detailRenderCache.get(tool) : undefined;
				const toolShowImages = Boolean(tool.showImages);
				let rawDetail: readonly string[];
				if (
					cachedDetail &&
					cachedDetail.width === detailWidth &&
					cachedDetail.result === tool.result &&
					cachedDetail.expanded === detailOpen &&
					cachedDetail.editDiff === editDiff &&
					cachedDetail.showImages === toolShowImages
				) {
					rawDetail = cachedDetail.lines;
				} else {
					rawDetail = tool.render(detailWidth);
					if (!toolRunning && tool.result) {
						this.detailRenderCache.set(tool, {
							width: detailWidth,
							result: tool.result,
							expanded: detailOpen,
							editDiff,
							showImages: toolShowImages,
							lines: [...rawDetail],
						});
					}
				}
				// Drop leading empty spacer line from fallback tool renderers, and strip inline
				// image previews already rendered below the Progress frame.
				let startIdx = 0;
				while (startIdx < rawDetail.length && stripAnsi(rawDetail[startIdx]!).trim() === "") startIdx += 1;
				let endIdx = rawDetail.length;
				if (Array.isArray(tool.imageComponents) && tool.imageComponents.length > 0) {
					const firstImg = rawDetail.findIndex(isImageLine);
					if (firstImg >= 0) {
						endIdx = firstImg;
						while (endIdx > startIdx && stripAnsi(rawDetail[endIdx - 1]!).trim() === "") endIdx -= 1;
					}
				}
				const detailLines = rawDetail.slice(startIdx, endIdx);
				if (detailLines.length > 0) {
					const startBodyRow = bodyLines.length;
					for (const dl of detailLines) {
						bodyLines.push(boxRow(`${dim(detailIndent)}${dl}`, width, dim));
					}
					logicalDetails.push({
						startBodyRow,
						endBodyRow: bodyLines.length - 1,
						rowOffset: startIdx,
						indentCols,
						width: detailWidth,
						tool,
					});
				}
			}
		}

		// Cap tall step lists with the adaptive viewport limit and `↑/↓ N more` border
		// affordances, while giving any explicitly opened `[show]` tool detail full vertical
		// room so results are never clipped by the outer Progress frame.
		let openDetailLines = 0;
		for (const d of logicalDetails) {
			openDetailLines += d.endBodyRow - d.startBodyRow + 1;
		}
		const effectiveMaxBody = maxBody + openDetailLines;
		const maxOffset = Math.max(0, bodyLines.length - effectiveMaxBody);
		let offset = 0;
		if (maxOffset === 0) {
			this.stopScrollHold();
			if (this.state.scrollOffset != null) this.state.scrollOffset = null;
		} else if (this.state.scrollOffset != null) {
			offset = Math.max(0, Math.min(this.state.scrollOffset, maxOffset));
			this.state.scrollOffset = offset;
		} else {
			// Auto mode always tails the newest row. Anchoring to an early error would fight
			// the running-anchor: in every inter-tool gap nothing is running, so the viewport
			// bounced error → bottom → error for the rest of the turn.
			offset = maxOffset;
		}

		const visibleBody = maxOffset > 0 ? bodyLines.slice(offset, offset + effectiveMaxBody) : bodyLines;
		const above = offset;
		const below = bodyLines.length - (offset + visibleBody.length);
		const aboveLabel = above > 0 ? `\u2191 ${above} more` : "";
		const belowLabel = below > 0 ? `\u2193 ${below} more` : "";
		const scrollPaint = chatboxPrimaryPaint(th);

		// Leading spacer separates the progress box cleanly from the preceding user bubble.
		const topLine = renderTopBorder(width, headerLeft, aboveLabel ? scrollPaint(aboveLabel) : "", headerRight, dim);
		const showBottomHide = visibleBody.length + 2 > bottomHideThreshold;
		const botCenter = [belowLabel ? scrollPaint(belowLabel) : "", showBottomHide ? dim(HIDE_LABEL) : ""]
			.filter(Boolean)
			.join(` ${dim("·")} `);
		const botLine = renderBottomBorder(width, dim, botCenter);
		const lines: string[] = ["", topLine, ...visibleBody, botLine];
		const botRow = lines.length - 1;
		const imageTray = this.renderImageTray(width, lines.length, th, autoOpen);
		if (imageTray.lines.length > 0) lines.push(...imageTray.lines);

		const headerBoxToggleSpans = [
			...buttonSpan(topLine, 1, HIDE_LABEL, width - 1),
			...(showBottomHide ? buttonSpan(botLine, botRow, HIDE_LABEL, width - 1) : []),
		];
		const headerToggleSpans = showAllToggle ? buttonSpan(topLine, 1, toggleText, width - 1) : [];
		const scrollUpSpans = aboveLabel ? buttonSpan(topLine, 1, aboveLabel, width - 1) : [];
		const scrollDownSpans = belowLabel ? buttonSpan(botLine, botRow, belowLabel, width - 1) : [];

		const visEndExclusive = offset + visibleBody.length;
		const hitPhases: HitPhaseRow[] = [];
		for (const p of logicalPhases) {
			if (p.bodyRow >= offset && p.bodyRow < visEndExclusive) {
				hitPhases.push({ row: 2 + (p.bodyRow - offset), phaseIndex: p.phaseIndex });
			}
		}
		const hitTools: HitToolRow[] = [];
		for (const t of logicalTools) {
			if (t.bodyRow >= offset && t.bodyRow < visEndExclusive) {
				const row = 2 + (t.bodyRow - offset);
				const renderedRow = visibleBody[t.bodyRow - offset]!;
				hitTools.push({ row, tool: t.tool, hintSpans: buttonSpan(renderedRow, row, t.hintLabel, width - 1) });
			}
		}
		const hitDetails: HitDetailRegion[] = [];
		for (const d of logicalDetails) {
			const visStart = Math.max(d.startBodyRow, offset);
			const visEnd = Math.min(d.endBodyRow, visEndExclusive - 1);
			if (visStart <= visEnd) {
				hitDetails.push({
					startRow: 2 + (visStart - offset),
					endRow: 2 + (visEnd - offset),
					rowOffset: d.rowOffset + (visStart - d.startBodyRow),
					indentCols: d.indentCols,
					width: d.width,
					tool: d.tool,
				});
			}
		}

		this.lastHitMap = {
			width,
			maxBody: effectiveMaxBody,
			boxExpanded: true,
			summaryRow: null,
			headerBoxToggleSpans,
			headerToggleSpans,
			imagesToggleSpans: imageTray.toggleSpans,
			imagesRow: imageTray.row,
			imagesExpanded: imageTray.expanded,
			imageItems: imageTray.items,
			scrollUpSpans,
			scrollDownSpans,
			scrollOffset: offset,
			maxOffset,
			scrollStep: Math.max(1, Math.floor(maxBody / 2)),
			allExpanded,
			phases: hitPhases,
			tools: hitTools,
			details: hitDetails,
		};
		this.frameCache = {
			width,
			maxBody,
			bottomHideThreshold,
			editDiff,
			theme: th,
			spin,
			interactionVersion: this.state.interactionVersion,
			scrollOffset: this.state.scrollOffset,
			autoHoldOpen: Boolean(this.state.autoHoldOpen),
			itemsSig,
			lines,
		};
		return lines;
	}

	private togglePhase(hit: RenderedHitMap, hitPhase: HitPhaseRow): boolean {
		const phases = buildPhases(this.items);
		const phase = phases[hitPhase.phaseIndex];
		if (!phase) return false;
		const nextExp = !this.isPhaseExpanded(phase, hitPhase.phaseIndex, phases.length);
		const clickedBodyRow = hit.scrollOffset + (hitPhase.row - 2);
		if (nextExp && clickedBodyRow > hit.scrollOffset + Math.max(1, hit.maxBody - 3)) {
			this.state.scrollOffset = Math.max(hit.scrollOffset, clickedBodyRow - Math.max(1, hit.maxBody - 4));
		} else if (this.state.scrollOffset == null) {
			this.state.scrollOffset = hit.scrollOffset;
		}
		this.state.phaseOverrides.set(hitPhase.phaseIndex, nextExp);
		return true;
	}

	private toggleImageItem(imageIndex: number): void {
		const map = (this.state.imageItemOverrides ??= new Map());
		const cur = map.get(imageIndex) ?? true;
		map.set(imageIndex, !cur);
	}

	private toggleTool(hit: RenderedHitMap, hitTool: HitToolRow): void {
		const nextOpen = !this.isDetailOpen(hitTool.tool);
		const clickedBodyRow = hit.scrollOffset + (hitTool.row - 2);
		if (nextOpen && clickedBodyRow > hit.scrollOffset + Math.max(1, hit.maxBody - 5)) {
			this.state.scrollOffset = Math.max(hit.scrollOffset, clickedBodyRow - 1);
		} else if (this.state.scrollOffset == null) {
			this.state.scrollOffset = hit.scrollOffset;
		}
		this.setDetailOpen(hitTool.tool, nextOpen);
	}

	handleMouse(event: ProgressMouseEvent): unknown {
		// Swallow the release/drag/click tail of an action already performed on press,
		// independent of whether a re-render has painted yet or the pointer drifted by 1 cell.
		if (event.type === "press") {
			this.stopScrollHold();
			this.pressConsumed = false;
			this.suppressNextClick = false;
		} else if (this.pressConsumed) {
			if (event.type === "release") {
				this.stopScrollHold();
				this.pressConsumed = false;
				this.suppressNextClick = true;
				return { handled: true, render: false };
			}
			if (event.type === "drag") {
				return { handled: true, render: false };
			}
		} else if (this.suppressNextClick && event.type === "click") {
			this.suppressNextClick = false;
			return { handled: true, render: false };
		} else if (event.type === "release") {
			this.stopScrollHold();
		}

		if (!this.lastHitMap || (event.width > 0 && this.lastHitMap.width !== event.width)) {
			this.render(event.width);
		}
		const hit = this.lastHitMap;
		if (!hit) return undefined;

		// Forward any mouse event inside an open nested tool detail directly to the real ToolExecutionComponent.
		for (const region of hit.details) {
			if (
				event.y >= region.startRow &&
				event.y <= region.endRow &&
				event.x >= region.indentCols &&
				event.x < region.indentCols + region.width
			) {
				const wasOpen = this.isDetailOpen(region.tool);
				const localEvent = {
					...event,
					x: event.x - region.indentCols,
					y: event.y - region.startRow + region.rowOffset,
					width: region.width,
					height: region.endRow - region.startRow + 1 + region.rowOffset,
				};
				const res = forwardMouseEvent(region.tool, localEvent);
				// If clicking [hide] or the body inside the nested tool box collapsed it, keep box state in sync.
				if (wasOpen && !this.isDetailOpen(region.tool)) {
					this.state.detailOpen.set(region.tool, false);
					this.bumpAndRequestRender();
				} else if (res) {
					this.state.interactionVersion += 1;
				}
				return res;
			}
		}

		const onHeaderBoxToggle = inSpans(hit.headerBoxToggleSpans, event.y, event.x);
		const onHeaderToggle = inSpans(hit.headerToggleSpans, event.y, event.x);
		const onImagesToggle = inSpans(hit.imagesToggleSpans, event.y, event.x);
		const hitImageItem = hit.imageItems.find((it) => it.row === event.y);
		const onImageItemHint = hitImageItem ? inSpans(hitImageItem.hintSpans, event.y, event.x) : false;
		const onImageItemChevron = Boolean(hitImageItem && event.x >= 1 && event.x <= 5);
		const onScrollUp = inSpans(hit.scrollUpSpans, event.y, event.x);
		const onScrollDown = inSpans(hit.scrollDownSpans, event.y, event.x);
		const hitPhase = hit.phases.find((p) => p.row === event.y);
		const onPhaseChevron = Boolean(hitPhase && event.x >= 1 && event.x <= 6);
		const hitTool = hit.tools.find((t) => t.row === event.y);
		const onToolHint = hitTool ? inSpans(hitTool.hintSpans, event.y, event.x) : false;

		// Explicit controls ([show], [hide], [expand all], [collapse all], ↑/↓ N more, and
		// phase/image ▸/▾ chevron) act immediately on left press so 1-cell drift never drops the action.
		if ((onHeaderBoxToggle || onHeaderToggle || onImagesToggle || onImageItemHint || onImageItemChevron || onScrollUp || onScrollDown || onToolHint || onPhaseChevron) && event.type === "press" && event.button === "left") {
			if (onScrollUp || onScrollDown) {
				const dir: -1 | 1 = onScrollUp ? -1 : 1;
				const next = Math.max(0, Math.min(hit.maxOffset, hit.scrollOffset + dir * Math.max(1, hit.scrollStep)));
				this.state.scrollOffset = next;
				this.pressConsumed = true;
				this.startScrollHold(dir);
				this.bumpAndRequestRender();
				return { handled: true, render: true };
			}
			if (onImagesToggle) {
				this.state.imagesExpanded = !hit.imagesExpanded;
			} else if ((onImageItemHint || onImageItemChevron) && hitImageItem) {
				this.toggleImageItem(hitImageItem.imageIndex);
			} else if (onHeaderBoxToggle) {
				const nextBox = !hit.boxExpanded;
				this.state.boxExpanded = nextBox;
				this.state.autoHoldOpen = false;
				liveRunBoxes.delete(this);
				cancelAutoCollapse(this);
				if (!nextBox) {
					this.state.scrollOffset = null;
					for (const item of this.items) {
						if (isToolComponent(item)) this.setDetailOpen(item, false);
					}
				}
			} else if (onHeaderToggle) {
				const nextAll = !hit.allExpanded;
				this.state.phaseOverrides.clear();
				this.state.allOverride = nextAll;
				this.state.scrollOffset = nextAll ? 0 : null;
				if (!nextAll) {
					for (const item of this.items) {
						if (isToolComponent(item)) this.setDetailOpen(item, false);
					}
				}
			} else if (onToolHint && hitTool) {
				this.toggleTool(hit, hitTool);
			} else if (onPhaseChevron && hitPhase) {
				this.togglePhase(hit, hitPhase);
			}
			this.pressConsumed = true;
			this.bumpAndRequestRender();
			return { handled: true, render: true };
		}

		// Row body clicks act on single left click so drag-to-select still works for copying text.
		if (event.type === "click" && event.button === "left" && (event.clickCount ?? 1) === 1) {
			if (!hit.imagesExpanded && hit.imagesRow === event.y) {
				this.state.imagesExpanded = true;
				this.bumpAndRequestRender();
				return { handled: true, render: true };
			}
			if (hitImageItem) {
				this.toggleImageItem(hitImageItem.imageIndex);
				this.bumpAndRequestRender();
				return { handled: true, render: true };
			}
			if (!hit.boxExpanded && hit.summaryRow === event.y) {
				this.state.boxExpanded = true;
				this.state.autoHoldOpen = false;
				liveRunBoxes.delete(this);
				cancelAutoCollapse(this);
				this.bumpAndRequestRender();
				return { handled: true, render: true };
			}
			if (hitPhase && this.togglePhase(hit, hitPhase)) {
				this.bumpAndRequestRender();
				return { handled: true, render: true };
			}
			if (hitTool) {
				this.toggleTool(hit, hitTool);
				this.bumpAndRequestRender();
				return { handled: true, render: true };
			}
		}

		return undefined;
	}
}

// Persistent plain state across /reload (WeakMap keyed by the turn's first tool);
// component instances stay module-local so /reload always runs the freshly loaded class.
const PROGRESS_STATES_KEY = Symbol.for("pi-arnative.progressGroupStates");
const moduleBoxes = new WeakMap<object, TurnProgressBoxComponent>();

const DEFAULT_AUTO_COLLAPSE_DELAY_MS = 3000;
let autoCollapseDelayMs = DEFAULT_AUTO_COLLAPSE_DELAY_MS;
let agentTurnActive = false;
const liveRunToolCallIds = new Set<string>();
const liveRunBoxes = new Set<TurnProgressBoxComponent>();
const pendingCollapseTimers = new Map<TurnProgressBoxComponent, ReturnType<typeof setTimeout>>();

function cancelAutoCollapse(box: TurnProgressBoxComponent): void {
	const timer = pendingCollapseTimers.get(box);
	if (timer) {
		clearTimeout(timer);
		pendingCollapseTimers.delete(box);
	}
}

function clearAllAutoCollapseTimers(): void {
	for (const timer of pendingCollapseTimers.values()) clearTimeout(timer);
	pendingCollapseTimers.clear();
	liveRunBoxes.clear();
}

export function onProgressAgentStart(): void {
	agentTurnActive = true;
	liveRunToolCallIds.clear();
}

export function onProgressToolStart(toolCallId?: string): void {
	agentTurnActive = true;
	if (toolCallId) liveRunToolCallIds.add(toolCallId);
}

export function onProgressAgentEnd(): void {
	agentTurnActive = false;
	liveRunToolCallIds.clear();
	const boxes = [...liveRunBoxes];
	liveRunBoxes.clear();
	for (const box of boxes) {
		box.scheduleAutoCollapse(autoCollapseDelayMs);
	}
}

export function onProgressSessionReset(): void {
	agentTurnActive = false;
	liveRunToolCallIds.clear();
	clearAllAutoCollapseTimers();
}

export function registerProgressGroupLifecycle(pi: ExtensionAPI): void {
	pi.on("agent_start", async () => {
		onProgressAgentStart();
	});
	pi.on("tool_execution_start", async (event) => {
		onProgressToolStart((event as { toolCallId?: string } | undefined)?.toolCallId);
	});
	pi.on("agent_end", async () => {
		onProgressAgentEnd();
	});
	pi.on("session_start", async () => {
		onProgressSessionReset();
	});
	pi.on("session_shutdown", async () => {
		onProgressSessionReset();
	});
}

function getProgressStates(): WeakMap<object, TurnBoxState> {
	const g = globalThis as Record<symbol, WeakMap<object, TurnBoxState> | undefined>;
	let states = g[PROGRESS_STATES_KEY];
	if (!states) {
		states = new WeakMap();
		g[PROGRESS_STATES_KEY] = states;
	}
	return states;
}

function boxForAnchor(anchor: object): TurnProgressBoxComponent {
	let box = moduleBoxes.get(anchor);
	if (!box) {
		const states = getProgressStates();
		let state = states.get(anchor);
		if (!state) {
			state = {
				phaseOverrides: new Map(),
				detailOpen: new WeakMap(),
				interactionVersion: 0,
			};
			states.set(anchor, state);
		}
		box = new TurnProgressBoxComponent(state);
		moduleBoxes.set(anchor, box);
	}
	return box;
}

/** Synchronize all turn progress boxes with Pi's Ctrl+O (`setToolsExpanded`) shortcut. */
export function syncProgressBoxesExpanded(children: readonly unknown[], expanded: boolean): void {
	const states = getProgressStates();
	let changed = false;
	for (const child of children) {
		if (!child || typeof child !== "object") continue;
		const state = states.get(child);
		if (!state) continue;
		state.phaseOverrides.clear();
		state.detailOpen = new WeakMap();
		state.boxExpanded = expanded;
		if (!expanded) {
			state.imagesExpanded = false;
			state.imageItemOverrides?.clear();
		}
		state.autoHoldOpen = false;
		state.allOverride = expanded;
		state.scrollOffset = expanded ? 0 : null;
		state.interactionVersion += 1;
		changed = true;
	}
	if (changed) {
		for (const fn of layoutListeners) fn();
	}
}

/**
 * Project raw `chatContainer.children` into virtual render children:
 * contiguous runs of intermediate assistant messages + tool executions become one
 * `TurnProgressBoxComponent`, while user messages and final conclusion assistant messages
 * pass through unchanged.
 */
export function projectTranscriptChildren(
	children: readonly unknown[],
	requestRender?: () => void,
): unknown[] {
	if (activeToolLayout() !== "Grouped") return [...children];

	const out: unknown[] = [];
	let i = 0;

	while (i < children.length) {
		const child = children[i];
		if (!isSilentIntermediateAssistant(child) && !isToolComponent(child)) {
			out.push(child);
			i += 1;
			continue;
		}

		// Collect contiguous run of silent intermediate assistants and tool executions.
		// Assistant messages with visible text stay outside as normal chat messages.
		const run: (AssistantLike | ToolLike)[] = [];
		let firstVisibleTool: ToolLike | undefined;
		while (i < children.length) {
			const cur = children[i];
			if (isSilentIntermediateAssistant(cur)) {
				run.push(cur);
				i += 1;
			} else if (isToolComponent(cur)) {
				run.push(cur);
				if (!cur.hideComponent && !firstVisibleTool) firstVisibleTool = cur;
				i += 1;
			} else {
				break;
			}
		}

		// A run with zero visible tools (e.g. tool call streaming hasn't created a component yet)
		// passes through untouched so nothing disappears.
		if (!firstVisibleTool) {
			for (const item of run) out.push(item);
			continue;
		}

		const box = boxForAnchor(firstVisibleTool);
		box.update(run, requestRender);
		out.push(box);
	}

	return out;
}

// Keep Ctrl+O (`setToolsExpanded`) synchronized with progress box accordion state.
if (InteractiveMode?.prototype) {
	const modeProto = InteractiveMode.prototype as unknown as Record<string, unknown>;
	if (typeof modeProto.setToolsExpanded === "function") {
		patchOnce(
			modeProto,
			"setToolsExpanded",
			(orig) =>
				function (this: { chatContainer?: { children?: unknown[] } }, expanded: boolean) {
					const res = orig.call(this, expanded);
					if (Array.isArray(this.chatContainer?.children)) {
						syncProgressBoxesExpanded(this.chatContainer.children, expanded);
					}
					return res;
				},
		);
	}
}

export const __test = {
	TEST_TOOL_MARKER,
	TEST_ASSISTANT_MARKER,
	PROGRESS_BOX_MARKER,
	EXPAND_ALL_LABEL,
	COLLAPSE_ALL_LABEL,
	SHOW_LABEL,
	HIDE_LABEL,
	DEFAULT_AUTO_COLLAPSE_DELAY_MS,
	extractNarration,
	countDiffStats,
	heuristicPhaseTitle,
	onProgressAgentStart,
	onProgressToolStart,
	onProgressAgentEnd,
	onProgressSessionReset,
	setAutoCollapseDelayMs(ms: number) {
		autoCollapseDelayMs = ms;
	},
};
