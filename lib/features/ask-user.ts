/**
 * Structured `ask_user_question` tool for @bismawy/pi-arnative.
 *
 * - Supports custom-model delegation (Hybrid: Refine drafted questions OR Author from
 *   goal/ambiguities using a stronger model configured in `/arnative` → `Ask`).
 * - Renders an Arnative-styled interactive TUI dialog (single/multi-select, tabs,
 *   automatic `Type something.` custom input, side-by-side or stacked `preview`,
 *   submit review tab) with RPC native-dialog fallback and non-interactive reconciler.
 */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	ASK_PROMPT_GUIDELINES,
	ASK_PROMPT_SNIPPET,
	ASK_TOOL_DESCRIPTION,
	ASK_TOOL_NAME,
	AskUserParamsSchema,
	CUSTOM_ROW_LABEL,
	SMART_QUESTION_SYSTEM_PROMPT,
	activeAskMode,
	activeAskModel,
	activeAskThinking,
	buildDelegationUserPrompt,
	buildQuestionnaireResponse,
	extractSessionSnippet,
	formatAnswerBullets,
	formatAnswerValue,
	normalizeQuestions,
	parseDelegatedResponse,
	parseModelSpec,
	prepareAskArguments,
	validateQuestions,
	type AskMode,
	type AskUserParams,
	type QuestionAnswer,
	type QuestionData,
	type QuestionnaireResult,
} from "../ask-user.ts";
import { softOf, softSecondaryOf, thinkingColorOf } from "../ansi.ts";
import { boxRow, paintKeycapLegend, renderBoxLines, screenTitle, type BoxTheme } from "../box.ts";
import { INPUT_LEGEND, InputPicker } from "../list-picker.ts";

/** Hard timeout for refining drafted questions (falls back to draft on timeout). */
export const DELEGATION_TIMEOUT_MS = 25_000;
/** Longer timeout for authoring questions from scratch (/ask, /plan, Hybrid author) where no draft exists. */
export const AUTHOR_TIMEOUT_MS = 60_000;
/** Double-Esc window so a stray split ConPTY `\x1b` byte never silently cancels the dialog. */
export const CANCEL_CONFIRM_WINDOW_MS = 1_500;
/** Elapsed threshold where waiting on a remote-bridged tool call risks an upstream timeout. */
export const REMOTE_WAIT_WARN_MS = 180_000;
const WAIT_TICK_MS = 15_000;
const DELEGATE_WIDGET_KEY = "arnative-ask-delegate";
const BEL = "\x07";
const SIDE_BY_SIDE_MIN_WIDTH = 92;

function isRemoteModel(model: { provider?: string; id?: string } | undefined): boolean {
	const id = model?.id ?? "";
	return id.startsWith("remote/") || id.startsWith("remote-magpie/");
}

function isConfirmKey(data: string): boolean {
	return matchesKey(data, "enter") || matchesKey(data, "return") || data === "\n";
}

function formatWaitElapsed(ms: number): string {
	const totalMinutes = Math.floor(ms / 60_000);
	return `${Math.max(1, totalMinutes)}m`;
}

export interface DelegationOutcome {
	questions: QuestionData[];
	delegatedModel?: string;
	delegatedAction?: "refined" | "authored" | "fallback";
	fallbackReason?: string;
}

function sameModel(
	active: { provider?: string; id?: string } | undefined,
	target: { provider: string; modelId: string },
): boolean {
	if (!active?.provider || !active?.id) return false;
	return active.provider === target.provider && active.id === target.modelId;
}

function extractAssistantText(msg: { content?: unknown } | null | undefined): string {
	const content = msg?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: unknown; text?: unknown };
		if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
	}
	return parts.join("\n");
}

function emitTerminalBell(): void {
	try {
		if (process.stdout.isTTY) process.stdout.write(BEL);
	} catch {
		// Best-effort attention cue.
	}
}

/**
 * Resolve final questions: either directly from `params.questions`, or via the configured
 * custom question model (Refine / Hybrid). Always falls back cleanly to valid draft
 * questions on timeout, abort, missing model, or invalid JSON output.
 */
export async function resolveQuestions(
	params: AskUserParams,
	ctx: ExtensionContext,
	signal?: AbortSignal,
	opts: {
		mode?: AskMode;
		modelSpec?: string;
		thinking?: string;
		timeoutMs?: number;
	} = {},
): Promise<DelegationOutcome | { error: string; message: string }> {
	const draft = Array.isArray(params.questions) && params.questions.length > 0
		? normalizeQuestions(params.questions)
		: null;
	const mode = opts.mode ?? activeAskMode();
	const modelSpec = (opts.modelSpec ?? activeAskModel()).trim();
	const thinking = opts.thinking ?? activeAskThinking();
	const parsedSpec = parseModelSpec(modelSpec);

	const hasAuthorInputs = Boolean(
		params.goal?.trim() ||
		params.context?.trim() ||
		(Array.isArray(params.ambiguities) && params.ambiguities.some((a) => a.trim().length > 0)),
	);

	// Decide whether to delegate to the configured custom model.
	const canDelegate = mode !== "Off" && parsedSpec !== null;
	const action: "refine" | "author" | null = !canDelegate
		? null
		: draft
			? "refine"
			: mode === "Hybrid" && hasAuthorInputs
				? "author"
				: null;

	// If no delegation applies, validate and return draft directly.
	if (!action || !parsedSpec) {
		if (!draft) {
			return {
				error: "no_questions",
				message:
					"Error: `questions` is required unless a custom question model is configured in /arnative → Ask (Hybrid mode) and goal/ambiguities are supplied.",
			};
		}
		const valid = validateQuestions(draft);
		if (!valid.ok) return valid;
		return { questions: draft };
	}

	// Skip redundant self-delegation on refine when the configured model is already active.
	if (action === "refine" && sameModel(ctx.model, parsedSpec)) {
		const valid = validateQuestions(draft!);
		if (!valid.ok) return valid;
		return { questions: draft! };
	}

	const model = ctx.modelRegistry?.find?.(parsedSpec.provider, parsedSpec.modelId);
	if (!model) {
		if (draft) {
			const valid = validateQuestions(draft);
			if (!valid.ok) return valid;
			return {
				questions: draft,
				delegatedModel: modelSpec,
				delegatedAction: "fallback",
				fallbackReason: `Configured question model "${modelSpec}" not found in registry`,
			};
		}
		return {
			error: "model_not_found",
			message: `Error: Configured question model "${modelSpec}" was not found. Pass explicit \`questions\` or update /arnative → Ask.`,
		};
	}

	const timeoutMs = opts.timeoutMs ?? (action === "author" ? AUTHOR_TIMEOUT_MS : DELEGATION_TIMEOUT_MS);
	const controller = new AbortController();
	let timedOut = false;
	const onOuterAbort = () => controller.abort(signal?.reason);
	if (signal) {
		if (signal.aborted) controller.abort(signal.reason);
		else signal.addEventListener("abort", onOuterAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`));
	}, timeoutMs);
	timer.unref?.();

	const widgetLabel = action === "refine"
		? `Refining questions with ${modelSpec}…`
		: `Authoring questions with ${modelSpec}…`;
	ctx.ui?.setWidget?.(DELEGATE_WIDGET_KEY, [widgetLabel], { placement: "aboveEditor" });

	try {
		const entries = ctx.sessionManager?.buildContextEntries?.() ?? ctx.sessionManager?.getBranch?.() ?? [];
		const snippet = extractSessionSnippet(entries);
		const userPrompt = buildDelegationUserPrompt(action, params, snippet);
		const context = {
			systemPrompt: SMART_QUESTION_SYSTEM_PROMPT,
			messages: [
				{
					role: "user" as const,
					content: [{ type: "text" as const, text: userPrompt }],
					timestamp: Date.now(),
				},
			],
		};

		const streamOptions: Record<string, unknown> = { signal: controller.signal };
		if (thinking && thinking !== "off") streamOptions.reasoning = thinking;

		let finalMessage: { content?: unknown; stopReason?: string; errorMessage?: string } | undefined;
		if (typeof ctx.modelRegistry.streamSimple === "function") {
			const stream = ctx.modelRegistry.streamSimple(model as never, context as never, streamOptions as never);
			finalMessage = await stream.result();
		} else if (typeof ctx.modelRegistry.complete === "function") {
			finalMessage = await ctx.modelRegistry.complete(model as never, context as never, streamOptions as never);
		} else {
			throw new Error("ModelRegistry has neither streamSimple nor complete");
		}

		if (finalMessage?.stopReason === "error") {
			throw new Error(finalMessage.errorMessage || "delegated model returned error");
		}
		if (finalMessage?.stopReason === "aborted" || controller.signal.aborted) {
			throw new Error(
				timedOut
					? `timed out after ${Math.round(timeoutMs / 1000)}s`
					: finalMessage?.errorMessage || "aborted",
			);
		}

		const parsed = parseDelegatedResponse(extractAssistantText(finalMessage));
		if (parsed) {
			const valid = validateQuestions(parsed);
			if (valid.ok) {
				return {
					questions: parsed,
					delegatedModel: modelSpec,
					delegatedAction: action === "refine" ? "refined" : "authored",
				};
			}
		}

		if (draft) {
			const valid = validateQuestions(draft);
			if (!valid.ok) return valid;
			return {
				questions: draft,
				delegatedModel: modelSpec,
				delegatedAction: "fallback",
				fallbackReason: "Delegated response did not contain valid questions",
			};
		}
		return {
			error: "delegation_invalid",
			message: `Error: Question model "${modelSpec}" did not return valid structured questions. Call ask_user_question again with explicit \`questions\`.`,
		};
	} catch (err) {
		const reason = timedOut
			? `timed out after ${Math.round(timeoutMs / 1000)}s`
			: err instanceof Error
				? err.message
				: String(err);
		if (draft) {
			const valid = validateQuestions(draft);
			if (!valid.ok) return valid;
			return {
				questions: draft,
				delegatedModel: modelSpec,
				delegatedAction: "fallback",
				fallbackReason: reason,
			};
		}
		return {
			error: "delegation_failed",
			message: `Error: Question model "${modelSpec}" failed (${reason}). Call ask_user_question again with explicit \`questions\`.`,
		};
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onOuterAbort);
		ctx.ui?.setWidget?.(DELEGATE_WIDGET_KEY, undefined);
	}
}

// ---------------------------------------------------------------------------
// Arnative TUI Questionnaire Component
// ---------------------------------------------------------------------------

interface TabDraft {
	/** Cursor row index within `0 .. question.options.length` (last row = Type something.). */
	cursor: number;
	/** Checked option indices for multiSelect. */
	checked: Set<number>;
	/** Committed single-select option index (null if unanswered or custom). */
	selectedOption: number | null;
	/** Custom text typed on the `Type something.` row. */
	customText: string;
}

export class AskUserDialog implements Component, Focusable {
	focused = false;
	private readonly theme: Theme;
	private readonly questions: readonly QuestionData[];
	private readonly delegatedLabel: string | undefined;
	private readonly onDone: (result: QuestionnaireResult) => void;
	private readonly requestRender: () => void;
	private readonly edge: (s: string) => string;
	private readonly now: () => number;
	private readonly openedAt: number;
	private readonly warnLongWait: boolean;
	private readonly cancelConfirmWindowMs: number;

	private tabIndex = 0;
	private readonly drafts: TabDraft[];
	private editingCustom = false;
	private readonly customInput: Input;
	private submitCursor = 0; // 0 = Submit answers, 1 = Cancel
	private finished = false;
	private pendingCancelUntil = 0;
	private cancelConfirmTimer: ReturnType<typeof setTimeout> | null = null;
	private waitTimer: ReturnType<typeof setInterval> | null = null;

	constructor(
		theme: Theme,
		questions: readonly QuestionData[],
		opts: {
			delegatedLabel?: string;
			thinkingLevel?: string;
			warnLongWait?: boolean;
			cancelConfirmWindowMs?: number;
			now?: () => number;
			onDone: (result: QuestionnaireResult) => void;
			requestRender: () => void;
		},
	) {
		this.theme = theme;
		this.questions = questions;
		this.delegatedLabel = opts.delegatedLabel;
		this.onDone = opts.onDone;
		this.requestRender = opts.requestRender;
		this.edge = thinkingColorOf(theme, opts.thinkingLevel);
		this.now = opts.now ?? Date.now;
		this.openedAt = this.now();
		this.warnLongWait = Boolean(opts.warnLongWait);
		this.cancelConfirmWindowMs = opts.cancelConfirmWindowMs ?? CANCEL_CONFIRM_WINDOW_MS;
		this.drafts = questions.map(() => ({
			cursor: 0,
			checked: new Set<number>(),
			selectedOption: null,
			customText: "",
		}));
		this.customInput = new Input({
			prompt: theme.fg("accent", "> "),
			placeholder: "Type your answer...",
			placeholderStyle: (t: string) => theme.fg("muted", t),
		});
		if (this.warnLongWait) {
			this.waitTimer = setInterval(() => {
				if (!this.finished) this.requestRender();
			}, WAIT_TICK_MS);
			this.waitTimer.unref?.();
		}
	}

	dispose(): void {
		if (this.cancelConfirmTimer) {
			clearTimeout(this.cancelConfirmTimer);
			this.cancelConfirmTimer = null;
		}
		if (this.waitTimer) {
			clearInterval(this.waitTimer);
			this.waitTimer = null;
		}
		this.pendingCancelUntil = 0;
	}

	invalidate(): void {
		/* stateless render */
	}

	private get isMultiQuestion(): boolean {
		return this.questions.length > 1;
	}

	private get submitTabIndex(): number {
		return this.questions.length;
	}

	private get onSubmitTab(): boolean {
		return this.isMultiQuestion && this.tabIndex === this.submitTabIndex;
	}

	private currentQuestion(): QuestionData {
		return this.questions[this.tabIndex]!;
	}

	private currentDraft(): TabDraft {
		return this.drafts[this.tabIndex]!;
	}

	private isAnswered(index: number): boolean {
		const q = this.questions[index]!;
		const d = this.drafts[index]!;
		if (q.multiSelect) return d.checked.size > 0 || d.customText.trim().length > 0;
		return d.selectedOption !== null || d.customText.trim().length > 0;
	}

	private buildAnswers(): QuestionAnswer[] {
		const answers: QuestionAnswer[] = [];
		for (let i = 0; i < this.questions.length; i++) {
			const q = this.questions[i]!;
			const d = this.drafts[i]!;
			const custom = d.customText.trim();
			if (q.multiSelect) {
				const selected = [...d.checked]
					.sort((a, b) => a - b)
					.map((idx) => q.options[idx]!.label);
				if (selected.length === 0 && !custom) continue;
				answers.push({
					questionIndex: i,
					question: q.question,
					kind: "multi",
					selected,
					answer: custom || null,
				});
			} else if (d.selectedOption !== null) {
				const opt = q.options[d.selectedOption]!;
				answers.push({
					questionIndex: i,
					question: q.question,
					kind: "option",
					answer: opt.label,
					...(opt.preview ? { preview: opt.preview } : {}),
				});
			} else if (custom) {
				answers.push({
					questionIndex: i,
					question: q.question,
					kind: "custom",
					answer: custom,
				});
			}
		}
		return answers;
	}

	private clearCancelArm(): void {
		if (this.cancelConfirmTimer) {
			clearTimeout(this.cancelConfirmTimer);
			this.cancelConfirmTimer = null;
		}
		this.pendingCancelUntil = 0;
	}

	private armOrConfirmCancel(): void {
		const ts = this.now();
		if (this.cancelConfirmWindowMs <= 0 || this.pendingCancelUntil > ts) {
			this.finish(true);
			return;
		}
		this.clearCancelArm();
		this.pendingCancelUntil = ts + this.cancelConfirmWindowMs;
		this.cancelConfirmTimer = setTimeout(() => {
			this.cancelConfirmTimer = null;
			this.pendingCancelUntil = 0;
			if (!this.finished) this.requestRender();
		}, this.cancelConfirmWindowMs);
		this.cancelConfirmTimer.unref?.();
		this.requestRender();
	}

	private finish(cancelled: boolean, error?: string): void {
		if (this.finished) return;
		this.finished = true;
		this.dispose();
		this.onDone({
			answers: this.buildAnswers(),
			cancelled,
			...(error ? { error } : {}),
		});
	}

	private openCustomEditor(): void {
		const draft = this.currentDraft();
		this.customInput.setValue(draft.customText);
		this.editingCustom = true;
		this.requestRender();
	}

	private commitCustomEditor(advance: boolean): void {
		const q = this.currentQuestion();
		const draft = this.currentDraft();
		const val = this.customInput.getValue().trim();
		draft.customText = val;
		if (!q.multiSelect && val) draft.selectedOption = null;
		this.editingCustom = false;
		if (advance && val) {
			if (!this.isMultiQuestion) {
				this.finish(false);
				return;
			}
			this.tabIndex = Math.min(this.submitTabIndex, this.tabIndex + 1);
		}
		this.requestRender();
	}

	handleInput(data: string): void {
		if (this.finished) return;

		if (data === "\x03" || matchesKey(data, "ctrl+c")) {
			this.finish(true);
			return;
		}

		if (this.editingCustom) {
			this.clearCancelArm();
			if (matchesKey(data, "escape")) {
				this.editingCustom = false;
				this.requestRender();
				return;
			}
			if (isConfirmKey(data)) {
				this.commitCustomEditor(!this.currentQuestion().multiSelect);
				return;
			}
			this.customInput.handleInput(data);
			this.requestRender();
			return;
		}

		// Guard cancel behind 2x Esc so a stray ConPTY split \x1b byte never wipes the dialog.
		if (matchesKey(data, "escape")) {
			this.armOrConfirmCancel();
			return;
		}

		const hadCancelArm = this.pendingCancelUntil > 0;
		if (hadCancelArm) this.clearCancelArm();

		// Tab / Shift+Tab switches questions when multi-question
		if (this.isMultiQuestion && matchesKey(data, "tab")) {
			this.tabIndex = (this.tabIndex + 1) % (this.questions.length + 1);
			this.requestRender();
			return;
		}
		if (this.isMultiQuestion && matchesKey(data, "shift+tab")) {
			this.tabIndex = (this.tabIndex + this.questions.length) % (this.questions.length + 1);
			this.requestRender();
			return;
		}

		if (this.onSubmitTab) {
			if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "k") || matchesKey(data, "j")) {
				this.submitCursor = this.submitCursor === 0 ? 1 : 0;
				this.requestRender();
				return;
			}
			if (matchesKey(data, "left")) {
				this.tabIndex = this.questions.length - 1;
				this.requestRender();
				return;
			}
			if (isConfirmKey(data)) {
				this.finish(this.submitCursor === 1);
				return;
			}
			if (hadCancelArm) this.requestRender();
			return;
		}

		const q = this.currentQuestion();
		const draft = this.currentDraft();
		const rowCount = q.options.length + 1; // +1 for "Type something."
		const customRowIdx = q.options.length;

		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			draft.cursor = (draft.cursor - 1 + rowCount) % rowCount;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			draft.cursor = (draft.cursor + 1) % rowCount;
			this.requestRender();
			return;
		}
		if (this.isMultiQuestion && matchesKey(data, "left")) {
			this.tabIndex = (this.tabIndex + this.questions.length) % (this.questions.length + 1);
			this.requestRender();
			return;
		}
		if (this.isMultiQuestion && matchesKey(data, "right")) {
			this.tabIndex = (this.tabIndex + 1) % (this.questions.length + 1);
			this.requestRender();
			return;
		}

		// Quick digit selection (1..4) for options
		if (data.length === 1 && data >= "1" && data <= String(q.options.length)) {
			const idx = Number(data) - 1;
			draft.cursor = idx;
			if (q.multiSelect) {
				if (draft.checked.has(idx)) draft.checked.delete(idx);
				else draft.checked.add(idx);
			} else {
				draft.selectedOption = idx;
				draft.customText = "";
				if (!this.isMultiQuestion) {
					this.finish(false);
					return;
				}
				this.tabIndex = Math.min(this.submitTabIndex, this.tabIndex + 1);
			}
			this.requestRender();
			return;
		}

		// Space toggles in multiSelect (or opens custom input on the last row)
		if (matchesKey(data, "space") && q.multiSelect) {
			if (draft.cursor === customRowIdx) {
				this.openCustomEditor();
			} else {
				if (draft.checked.has(draft.cursor)) draft.checked.delete(draft.cursor);
				else draft.checked.add(draft.cursor);
				this.requestRender();
			}
			return;
		}

		if (isConfirmKey(data)) {
			if (draft.cursor === customRowIdx) {
				this.openCustomEditor();
				return;
			}
			if (q.multiSelect) {
				// If nothing selected yet on this question, toggle focused option before advancing.
				if (draft.checked.size === 0 && !draft.customText.trim()) {
					draft.checked.add(draft.cursor);
				}
				if (!this.isMultiQuestion) {
					this.finish(false);
					return;
				}
				this.tabIndex = Math.min(this.submitTabIndex, this.tabIndex + 1);
				this.requestRender();
				return;
			}
			draft.selectedOption = draft.cursor;
			draft.customText = "";
			if (!this.isMultiQuestion) {
				this.finish(false);
				return;
			}
			this.tabIndex = Math.min(this.submitTabIndex, this.tabIndex + 1);
			this.requestRender();
			return;
		}

		if (hadCancelArm) this.requestRender();
	}

	private renderTabs(innerWidth: number): string {
		const fg = this.theme.fg.bind(this.theme);
		const bold = this.theme.bold?.bind(this.theme) ?? ((s: string) => s);
		const parts: string[] = [];
		for (let i = 0; i < this.questions.length; i++) {
			const q = this.questions[i]!;
			const active = i === this.tabIndex;
			const mark = this.isAnswered(i) ? fg("success", "✓") : fg("dim", "○");
			const label = active ? fg("accent", bold(q.header)) : fg("muted", q.header);
			parts.push(active ? `${fg("accent", "[")}${mark} ${label}${fg("accent", "]")}` : ` ${mark} ${label} `);
		}
		const submitActive = this.onSubmitTab;
		const submitLabel = submitActive ? fg("accent", bold("Submit")) : fg("muted", "Submit");
		parts.push(submitActive ? `${fg("accent", "[")}${submitLabel}${fg("accent", "]")}` : ` ${submitLabel} `);
		return truncateToWidth(parts.join(fg("dim", " · ")), innerWidth, "…");
	}

	private renderOptionLines(q: QuestionData, draft: TabDraft, colWidth: number): string[] {
		const fg = this.theme.fg.bind(this.theme);
		const bold = this.theme.bold?.bind(this.theme) ?? ((s: string) => s);
		const soft = softOf(this.theme);
		const lines: string[] = [];

		for (let i = 0; i < q.options.length; i++) {
			const opt = q.options[i]!;
			const focused = draft.cursor === i;
			const pointer = focused ? fg("accent", "❯") : " ";
			const num = fg("dim", `${i + 1}.`);
			const box = q.multiSelect
				? draft.checked.has(i)
					? fg("success", "[x]")
					: fg("dim", "[ ]")
				: draft.selectedOption === i
					? fg("success", "●")
					: "";
			const labelText = focused ? fg("accent", bold(opt.label)) : soft(opt.label);
			const prefix = box ? `${pointer} ${num} ${box} ` : `${pointer} ${num} `;
			const headWrapped = wrapTextWithAnsi(`${prefix}${labelText}`, colWidth);
			lines.push(...headWrapped);

			if (opt.description) {
				const indent = "     ";
				const descLines = wrapTextWithAnsi(opt.description, Math.max(10, colWidth - indent.length));
				for (const d of descLines) {
					lines.push(`${indent}${fg("muted", d)}`);
				}
			}
		}

		// Automatically appended "Type something." custom row (2-cell glyph column aligns with "1."/"2.")
		const customIdx = q.options.length;
		const focused = draft.cursor === customIdx;
		const pointer = focused ? fg("accent", "❯") : " ";
		const customTag = focused ? fg("accent", bold(CUSTOM_ROW_LABEL)) : fg("muted", CUSTOM_ROW_LABEL);
		const customBox = q.multiSelect
			? draft.customText.trim()
				? `${fg("success", "[x]")} `
				: `${fg("dim", "[ ]")} `
			: "";
		const previewVal = draft.customText.trim()
			? ` ${fg("dim", "·")} ${fg("success", truncateToWidth(draft.customText.trim(), Math.max(8, colWidth - 24), "…"))}`
			: "";
		lines.push(`${pointer} ${fg("dim", "\uf01f ")} ${customBox}${customTag}${previewVal}`);

		if (this.editingCustom) {
			this.customInput.focused = this.focused;
			lines.push("");
			lines.push(...this.customInput.render(colWidth));
		} else {
			this.customInput.focused = false;
		}

		return lines;
	}

	private renderPreviewBox(preview: string, boxWidth: number): string[] {
		const fg = this.theme.fg.bind(this.theme);
		const inner = Math.max(8, boxWidth - 4);
		const rawLines = preview.split("\n");
		const content: string[] = [fg("dim", "Preview")];
		for (const raw of rawLines.slice(0, 14)) {
			content.push(...wrapTextWithAnsi(raw, inner));
		}
		if (rawLines.length > 14) content.push(fg("dim", `… +${rawLines.length - 14} lines`));
		return renderBoxLines(this.theme as unknown as BoxTheme, boxWidth, content, undefined, "dim");
	}

	private renderQuestionBody(innerWidth: number): string[] {
		const fg = this.theme.fg.bind(this.theme);
		const bold = this.theme.bold?.bind(this.theme) ?? ((s: string) => s);
		const q = this.currentQuestion();
		const draft = this.currentDraft();
		const lines: string[] = [];

		if (this.isMultiQuestion) {
			lines.push(this.renderTabs(innerWidth));
			lines.push("");
		}

		const modeBadge = q.multiSelect ? ` ${fg("dim", "(multi-select)")}` : "";
		for (const qLine of wrapTextWithAnsi(`${bold(q.question)}${modeBadge}`, innerWidth)) {
			lines.push(qLine);
		}
		lines.push("");

		const focusedOption = draft.cursor < q.options.length ? q.options[draft.cursor] : undefined;
		const hasAnyPreview = !q.multiSelect && q.options.some((o) => Boolean(o.preview));
		const activePreview = !this.editingCustom ? focusedOption?.preview : undefined;

		if (hasAnyPreview && activePreview && innerWidth >= SIDE_BY_SIDE_MIN_WIDTH) {
			const gap = 2;
			const leftW = Math.floor((innerWidth - gap) * 0.48);
			const rightW = innerWidth - gap - leftW;
			const leftLines = this.renderOptionLines(q, draft, leftW);
			const rightLines = this.renderPreviewBox(activePreview, rightW);
			const total = Math.max(leftLines.length, rightLines.length);
			for (let i = 0; i < total; i++) {
				const l = leftLines[i] ?? "";
				const r = rightLines[i] ?? "";
				const pad = Math.max(0, leftW - visibleWidth(l));
				lines.push(`${truncateToWidth(l, leftW, "")}${" ".repeat(pad)}${" ".repeat(gap)}${r}`);
			}
		} else {
			lines.push(...this.renderOptionLines(q, draft, innerWidth));
			if (activePreview) {
				lines.push("");
				lines.push(...this.renderPreviewBox(activePreview, innerWidth));
			}
		}

		return lines;
	}

	private renderSubmitBody(innerWidth: number): string[] {
		const fg = this.theme.fg.bind(this.theme);
		const bold = this.theme.bold?.bind(this.theme) ?? ((s: string) => s);
		const lines: string[] = [this.renderTabs(innerWidth), "", bold("Review your answers"), ""];

		let unansweredCount = 0;
		for (let i = 0; i < this.questions.length; i++) {
			const q = this.questions[i]!;
			const d = this.drafts[i]!;
			let answerText = "";
			if (q.multiSelect) {
				const picked = [...d.checked].sort((a, b) => a - b).map((idx) => q.options[idx]!.label);
				if (d.customText.trim()) picked.push(d.customText.trim());
				answerText = picked.join(", ");
			} else if (d.selectedOption !== null) {
				answerText = q.options[d.selectedOption]!.label;
			} else if (d.customText.trim()) {
				answerText = d.customText.trim();
			}
			if (!answerText) {
				unansweredCount++;
				lines.push(`${fg("warning", "○")} ${fg("muted", q.header)}: ${fg("dim", "unanswered")}`);
			} else {
				const row = `${fg("success", "✓")} ${fg("muted", q.header)}: ${answerText}`;
				lines.push(...wrapTextWithAnsi(row, innerWidth));
			}
		}

		if (unansweredCount > 0) {
			lines.push("");
			lines.push(fg("warning", `${unansweredCount} question${unansweredCount > 1 ? "s" : ""} still unanswered — you can still submit or Tab back.`));
		}

		lines.push("");
		const submitRow = this.submitCursor === 0
			? `${fg("accent", "❯")} ${fg("accent", bold("Submit answers"))}`
			: `  ${fg("muted", "Submit answers")}`;
		const cancelRow = this.submitCursor === 1
			? `${fg("accent", "❯")} ${fg("accent", bold("Cancel"))}`
			: `  ${fg("muted", "Cancel")}`;
		lines.push(submitRow, cancelRow);

		return lines;
	}

	render(width: number): string[] {
		if (width < 12) return [];
		const fg = this.theme.fg.bind(this.theme);
		const bold = this.theme.bold?.bind(this.theme) ?? ((s: string) => s);
		const inner = Math.max(8, width - 4);
		const border = this.edge;
		const row = (content: string) => boxRow(content, width, border);

		const title = screenTitle("Question");
		const baseSubtitle = this.delegatedLabel
			? `via ${this.delegatedLabel}`
			: this.isMultiQuestion
				? `${this.questions.length} questions`
				: "Select an option or type your own";
		const elapsedMs = Math.max(0, this.now() - this.openedAt);
		let waitSuffix = "";
		if (this.warnLongWait && elapsedMs >= REMOTE_WAIT_WARN_MS) {
			waitSuffix = ` ${fg("warning", `· ${formatWaitElapsed(elapsedMs)} waiting (remote timeout risk)`)}`;
		} else if (elapsedMs >= 60_000) {
			waitSuffix = ` ${fg("dim", `· ${formatWaitElapsed(elapsedMs)}`)}`;
		}

		const body = this.onSubmitTab ? this.renderSubmitBody(inner) : this.renderQuestionBody(inner);

		const cancelArmed = !this.editingCustom && this.pendingCancelUntil > this.now();
		let footerLine: string;
		if (cancelArmed) {
			footerLine = fg("warning", "Press Esc again to cancel · any other key continues");
		} else {
			let legend: string;
			if (this.editingCustom) {
				legend = "[Enter] Save  [Esc] Cancel edit";
			} else if (this.onSubmitTab) {
				legend = "[↑↓] Move  [Tab] Questions  [Enter] Confirm  [Esc×2] Cancel";
			} else if (this.currentQuestion().multiSelect) {
				legend = this.isMultiQuestion
					? "[↑↓] Move  [Space] Toggle  [Tab] Next  [Enter] Continue  [Esc×2] Cancel"
					: "[↑↓] Move  [Space] Toggle  [Enter] Submit  [Esc×2] Cancel";
			} else {
				const optCount = this.currentQuestion().options.length;
				const pickHint = optCount > 1 ? `[1-${optCount}] Pick` : "[1] Pick";
				legend = this.isMultiQuestion
					? `[↑↓] Move  ${pickHint}  [Tab] Next  [Enter] Select  [Esc×2] Cancel`
					: `[↑↓] Move  ${pickHint}  [Enter] Select  [Esc×2] Cancel`;
			}
			footerLine = paintKeycapLegend(legend, this.theme as unknown as BoxTheme, softSecondaryOf(this.theme));
		}

		const top = border(`╭${"─".repeat(Math.max(0, width - 2))}╮`);
		const bottom = border(`╰${"─".repeat(Math.max(0, width - 2))}╯`);

		return [
			top,
			row(`${fg("accent", bold(title))}  ${fg("dim", baseSubtitle)}${waitSuffix}`),
			row(""),
			...body.map(row),
			row(""),
			row(footerLine),
			bottom,
		].map((l) => truncateToWidth(l, width, ""));
	}
}

// ---------------------------------------------------------------------------
// RPC / native dialog fallback (Zed, VS Code pendant, etc.)
// ---------------------------------------------------------------------------

async function runRpcFallback(
	ctx: ExtensionContext,
	questions: readonly QuestionData[],
	signal?: AbortSignal,
): Promise<QuestionnaireResult> {
	const answers: QuestionAnswer[] = [];
	const dialogOpts = signal ? { signal } : undefined;
	for (let i = 0; i < questions.length; i++) {
		if (signal?.aborted) {
			return { answers, cancelled: true, error: "aborted" };
		}
		const q = questions[i]!;
		const labels = [...q.options.map((o) => `${o.label} — ${o.description}`), CUSTOM_ROW_LABEL];
		const picked = dialogOpts
			? await ctx.ui.select(`${q.header}: ${q.question}`, labels, dialogOpts)
			: await ctx.ui.select(`${q.header}: ${q.question}`, labels);
		if (picked === undefined) {
			return { answers, cancelled: true, ...(signal?.aborted ? { error: "aborted" } : {}) };
		}
		const idx = labels.indexOf(picked);
		if (idx === q.options.length || idx < 0) {
			const typed = dialogOpts
				? await ctx.ui.input(q.question, "", dialogOpts)
				: await ctx.ui.input(q.question, "");
			if (typed === undefined || !typed.trim()) {
				return { answers, cancelled: true, ...(signal?.aborted ? { error: "aborted" } : {}) };
			}
			answers.push({
				questionIndex: i,
				question: q.question,
				kind: q.multiSelect ? "multi" : "custom",
				...(q.multiSelect ? { selected: [] } : {}),
				answer: typed.trim(),
			});
		} else {
			const opt = q.options[idx]!;
			answers.push({
				questionIndex: i,
				question: q.question,
				kind: q.multiSelect ? "multi" : "option",
				...(q.multiSelect ? { selected: [opt.label], answer: null } : { answer: opt.label }),
				...(!q.multiSelect && opt.preview ? { preview: opt.preview } : {}),
			});
		}
	}
	return { answers, cancelled: false };
}

/** Run the interactive or RPC questionnaire for the given questions and return the enriched result. */
export async function openAskQuestionsDialog(
	ctx: ExtensionContext,
	questions: readonly QuestionData[],
	opts: { delegatedLabel?: string; signal?: AbortSignal; warnLongWait?: boolean } = {},
): Promise<QuestionnaireResult | undefined> {
	if (opts.signal?.aborted) {
		return { answers: [], cancelled: true, error: "aborted" };
	}
	const mode = (ctx as { mode?: string }).mode;
	if (mode === "rpc" && typeof ctx.ui.select === "function") {
		return runRpcFallback(ctx, questions, opts.signal);
	}
	if (typeof ctx.ui.custom === "function") {
		let cleanupSignal: (() => void) | undefined;
		const firstTitle = questions[0]?.header || "Question";
		try {
			return await ctx.ui.custom<QuestionnaireResult>(
				(tui: TUI, theme: Theme, _kb, done) => {
					const dialog = new AskUserDialog(theme, questions, {
						delegatedLabel: opts.delegatedLabel,
						thinkingLevel: ctx.thinkingLevel,
						warnLongWait: opts.warnLongWait,
						onDone: (res) => {
							cleanupSignal?.();
							done(res);
						},
						requestRender: () => tui.requestRender(),
					});
					const onAbort = () => {
						dialog.dispose();
						done({ answers: [], cancelled: true, error: "aborted" });
					};
					if (opts.signal) {
						if (opts.signal.aborted) {
							queueMicrotask(onAbort);
						} else {
							opts.signal.addEventListener("abort", onAbort, { once: true });
							cleanupSignal = () => {
								opts.signal?.removeEventListener("abort", onAbort);
								cleanupSignal = undefined;
							};
						}
					}
					const origDispose = dialog.dispose.bind(dialog);
					dialog.dispose = () => {
						cleanupSignal?.();
						origDispose();
					};
					return dialog;
				},
				{ blocked: { kind: "question", message: firstTitle } },
			);
		} finally {
			cleanupSignal?.();
		}
	}
	if (typeof ctx.ui.select === "function") {
		return runRpcFallback(ctx, questions, opts.signal);
	}
	return undefined;
}

/** Deliver an interview prompt safely: always supply `deliverAs: "followUp"` so active
 *  streaming never throws and drops answers, and restore to editor on unexpected failure. */
export async function deliverInterviewPrompt(
	pi: Pick<ExtensionAPI, "sendUserMessage">,
	ctx: ExtensionCommandContext,
	prompt: string,
	label: string,
): Promise<boolean> {
	const isIdle = typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
	try {
		await Promise.resolve(pi.sendUserMessage(prompt, { deliverAs: "followUp" }));
		if (!isIdle) {
			ctx.ui.notify?.(`[arnative] ${label} answers queued as follow-up for the active turn.`, "info");
		}
		return true;
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		ctx.ui.setEditorText?.(prompt);
		ctx.ui.notify?.(
			`[arnative] Could not send ${label} answers (${reason}). Restored into editor; press Enter to send.`,
			"warning",
		);
		return false;
	}
}

/** Format manual `/ask` interview answers into a concise user message for the active agent. */
export function formatInterviewPrompt(topic: string, result: QuestionnaireResult): string {
	const lines = formatAnswerBullets(result);
	return `Clarified requirements for "${topic}":\n${lines.join("\n")}\n\nProceed using these decisions.`;
}

export interface InterviewOptions {
	/** Command name shown in notifications, e.g. "/ask" or "/plan". */
	commandName: string;
	/** Title shown in the topic InputPicker when no argument was passed. */
	pickerTitle: string;
	/** Description factory for the topic InputPicker. */
	pickerDescription: (targetModel: string) => string;
	/** Placeholder shown in the topic InputPicker. */
	placeholder: string;
	/** Optional extra context forwarded to `resolveQuestions`. */
	context?: string;
}

export interface InterviewOutcome {
	topic: string;
	result: QuestionnaireResult;
}

/** Shared interactive interview pipeline: resolves topic and model, authors structured
 *  questions via `resolveQuestions`, and collects user answers in the Arnative dialog. */
export async function runQuestionInterview(
	args: string,
	ctx: ExtensionCommandContext,
	opts: InterviewOptions,
): Promise<InterviewOutcome | null> {
	if (!ctx.hasUI) {
		ctx.ui.notify?.(`[arnative] ${opts.commandName} requires an interactive UI.`, "error");
		return null;
	}

	const configured = activeAskModel();
	const activeSpec = ctx.model?.provider && ctx.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : "";
	const targetModel = configured || activeSpec;
	if (!targetModel) {
		ctx.ui.notify?.("[arnative] No active or configured Ask model available.", "error");
		return null;
	}

	let topic = args.trim();
	if (!topic) {
		const entered = ctx.mode !== "tui" && typeof ctx.ui.input === "function"
			? await ctx.ui.input(`${opts.pickerTitle} (${targetModel})`, "")
			: typeof ctx.ui.custom === "function"
				? await ctx.ui.custom<string | null>(
					(tui, theme, _kb, done) =>
						new InputPicker(
							theme,
							{
								title: screenTitle(opts.pickerTitle),
								description: opts.pickerDescription(targetModel),
								legend: INPUT_LEGEND,
							},
							"",
							{
								done: (v) => done(v),
								cancel: () => done(null),
								requestRender: () => tui.requestRender(),
							},
							opts.placeholder,
							ctx.thinkingLevel,
						),
					{ blocked: { kind: "question", message: opts.pickerTitle } },
				)
				: null;
		if (!entered || !entered.trim()) return null;
		topic = entered.trim();
	}

	const resolved = await resolveQuestions(
		{
			goal: topic,
			ambiguities: [topic],
			...(opts.context?.trim() ? { context: opts.context.trim() } : {}),
		},
		ctx,
		undefined,
		{ mode: "Hybrid", modelSpec: targetModel },
	);
	if ("error" in resolved) {
		ctx.ui.notify?.(`[arnative] ${resolved.message}`, "error");
		return null;
	}

	const { questions, delegatedModel, delegatedAction } = resolved;
	const delegatedLabel = delegatedModel && delegatedAction && delegatedAction !== "fallback"
		? `${delegatedModel} (${delegatedAction})`
		: undefined;

	emitTerminalBell();
	const result = await openAskQuestionsDialog(ctx, questions, { delegatedLabel });
	if (!result) {
		ctx.ui.notify?.(`[arnative] This host cannot render the ${opts.pickerTitle} dialog.`, "error");
		return null;
	}
	if (result.cancelled || result.answers.length === 0) {
		ctx.ui.notify?.(`[arnative] ${opts.pickerTitle} interview cancelled.`, "info");
		return null;
	}

	return { topic, result };
}

/** Manual `/ask [topic]` command handler: authors structured questions via the configured
 *  question model (or active session model as fallback) and feeds answers into the chat. */
export async function runAskCommand(
	pi: Pick<ExtensionAPI, "sendUserMessage">,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const outcome = await runQuestionInterview(args, ctx, {
		commandName: "/ask",
		pickerTitle: "Ask",
		pickerDescription: (targetModel) => `Topic or requirements to clarify via ${targetModel}.`,
		placeholder: "e.g. Add caching to the API client",
	});
	if (!outcome) return;

	await deliverInterviewPrompt(pi, ctx, formatInterviewPrompt(outcome.topic, outcome.result), "Ask");
}

// ---------------------------------------------------------------------------
// Reconciler & tool registration
// ---------------------------------------------------------------------------

export function reconcileAskTool(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
	const active = pi.getActiveTools();
	const hasTool = active.includes(ASK_TOOL_NAME);
	if (!ctx.hasUI && hasTool) {
		pi.setActiveTools(active.filter((n) => n !== ASK_TOOL_NAME));
	} else if (ctx.hasUI && !hasTool) {
		pi.setActiveTools([...active, ASK_TOOL_NAME]);
	}
}

export default function registerAskUser(pi: ExtensionAPI): void {
	pi.registerTool({
		name: ASK_TOOL_NAME,
		label: "Ask User Question",
		description: ASK_TOOL_DESCRIPTION,
		promptSnippet: ASK_PROMPT_SNIPPET,
		promptGuidelines: ASK_PROMPT_GUIDELINES,
		parameters: AskUserParamsSchema,
		prepareArguments: prepareAskArguments,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!ctx.hasUI) {
				return {
					content: [{ type: "text" as const, text: "Error: UI not available (non-interactive mode)." }],
					details: { answers: [], cancelled: true, error: "no_ui" } satisfies QuestionnaireResult,
				};
			}

			const resolved = await resolveQuestions(params as unknown as AskUserParams, ctx, signal);
			if ("error" in resolved) {
				return {
					content: [{ type: "text" as const, text: resolved.message }],
					details: { answers: [], cancelled: true, error: resolved.error } satisfies QuestionnaireResult,
				};
			}

			const { questions, delegatedModel, delegatedAction, fallbackReason } = resolved;
			if (fallbackReason) {
				ctx.ui.notify?.(`[arnative] Ask model fallback (${fallbackReason}) — using drafted questions.`, "warning");
			}

			const delegatedLabel = delegatedModel && delegatedAction && delegatedAction !== "fallback"
				? `${delegatedModel} (${delegatedAction})`
				: undefined;

			emitTerminalBell();
			const result = await openAskQuestionsDialog(ctx, questions, {
				delegatedLabel,
				signal,
				warnLongWait: isRemoteModel(ctx.model),
			});

			if (!result) {
				return {
					content: [
						{
							type: "text" as const,
							text: "Error: This host cannot render the questionnaire dialog. Ask the questions as plain chat text instead.",
						},
					],
					details: { answers: [], cancelled: true, error: "no_custom_ui" } satisfies QuestionnaireResult,
				};
			}

			const enriched: QuestionnaireResult = {
				...result,
				...(delegatedModel ? { delegatedModel } : {}),
				...(delegatedAction ? { delegatedAction } : {}),
			};
			return buildQuestionnaireResponse(enriched, questions);
		},
	});

	pi.registerCommand("ask", {
		description: "Clarify requirements with the configured question model (/ask [topic])",
		handler: (args, ctx) => runAskCommand(pi, args, ctx),
	});

	pi.on("before_agent_start", (_event, ctx) => reconcileAskTool(pi, ctx));
}
