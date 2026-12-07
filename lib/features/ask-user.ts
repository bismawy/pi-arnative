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

/** Hard timeout so a slow custom model never wedges an interactive turn. */
export const DELEGATION_TIMEOUT_MS = 25_000;
const DELEGATE_WIDGET_KEY = "arnative-ask-delegate";
const BEL = "\x07";
const SIDE_BY_SIDE_MIN_WIDTH = 92;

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

	const timeoutMs = opts.timeoutMs ?? DELEGATION_TIMEOUT_MS;
	const controller = new AbortController();
	const onOuterAbort = () => controller.abort(signal?.reason);
	if (signal) {
		if (signal.aborted) controller.abort(signal.reason);
		else signal.addEventListener("abort", onOuterAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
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
		const reason = err instanceof Error ? err.message : String(err);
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

	private tabIndex = 0;
	private readonly drafts: TabDraft[];
	private editingCustom = false;
	private readonly customInput: Input;
	private submitCursor = 0; // 0 = Submit answers, 1 = Cancel

	constructor(
		theme: Theme,
		questions: readonly QuestionData[],
		opts: {
			delegatedLabel?: string;
			thinkingLevel?: string;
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

	private finish(cancelled: boolean): void {
		this.onDone({
			answers: this.buildAnswers(),
			cancelled,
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
		if (this.editingCustom) {
			if (matchesKey(data, "escape")) {
				this.editingCustom = false;
				this.requestRender();
				return;
			}
			if (matchesKey(data, "enter") || matchesKey(data, "return")) {
				this.commitCustomEditor(!this.currentQuestion().multiSelect);
				return;
			}
			this.customInput.handleInput(data);
			this.requestRender();
			return;
		}

		// Cancel everywhere on Esc
		if (matchesKey(data, "escape")) {
			this.finish(true);
			return;
		}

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
			if (matchesKey(data, "enter") || matchesKey(data, "return")) {
				this.finish(this.submitCursor === 1);
				return;
			}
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

		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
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
		}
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
			lines.push("");
			lines.push(...this.customInput.render(colWidth));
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
		const subtitle = this.delegatedLabel
			? `via ${this.delegatedLabel}`
			: this.isMultiQuestion
				? `${this.questions.length} questions`
				: "Select an option or type your own";

		const body = this.onSubmitTab ? this.renderSubmitBody(inner) : this.renderQuestionBody(inner);

		let legend: string;
		if (this.editingCustom) {
			legend = "[Enter] Save  [Esc] Cancel edit";
		} else if (this.onSubmitTab) {
			legend = "[↑↓] Move  [Tab] Questions  [Enter] Confirm  [Esc] Cancel";
		} else if (this.currentQuestion().multiSelect) {
			legend = this.isMultiQuestion
				? "[↑↓] Move  [Space] Toggle  [Tab] Next  [Enter] Continue  [Esc] Cancel"
				: "[↑↓] Move  [Space] Toggle  [Enter] Submit  [Esc] Cancel";
		} else {
			const optCount = this.currentQuestion().options.length;
			const pickHint = optCount > 1 ? `[1-${optCount}] Pick` : "[1] Pick";
			legend = this.isMultiQuestion
				? `[↑↓] Move  ${pickHint}  [Tab] Next  [Enter] Select  [Esc] Cancel`
				: `[↑↓] Move  ${pickHint}  [Enter] Select  [Esc] Cancel`;
		}

		const top = border(`╭${"─".repeat(Math.max(0, width - 2))}╮`);
		const bottom = border(`╰${"─".repeat(Math.max(0, width - 2))}╯`);

		return [
			top,
			row(`${fg("accent", bold(title))}  ${fg("dim", subtitle)}`),
			row(""),
			...body.map(row),
			row(""),
			row(paintKeycapLegend(legend, this.theme as unknown as BoxTheme, softSecondaryOf(this.theme))),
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
): Promise<QuestionnaireResult> {
	const answers: QuestionAnswer[] = [];
	for (let i = 0; i < questions.length; i++) {
		const q = questions[i]!;
		const labels = [...q.options.map((o) => `${o.label} — ${o.description}`), CUSTOM_ROW_LABEL];
		const picked = await ctx.ui.select(`${q.header}: ${q.question}`, labels);
		if (picked === undefined) {
			return { answers, cancelled: true };
		}
		const idx = labels.indexOf(picked);
		if (idx === q.options.length || idx < 0) {
			const typed = await ctx.ui.input(q.question, "");
			if (typed === undefined || !typed.trim()) {
				return { answers, cancelled: true };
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
	opts: { delegatedLabel?: string } = {},
): Promise<QuestionnaireResult | undefined> {
	const mode = (ctx as { mode?: string }).mode;
	if (mode === "rpc" && typeof ctx.ui.select === "function") {
		return runRpcFallback(ctx, questions);
	}
	if (typeof ctx.ui.custom === "function") {
		let result = await ctx.ui.custom<QuestionnaireResult>(
			(tui: TUI, theme: Theme, _kb, done) =>
				new AskUserDialog(theme, questions, {
					delegatedLabel: opts.delegatedLabel,
					thinkingLevel: ctx.thinkingLevel,
					onDone: done,
					requestRender: () => tui.requestRender(),
				}),
		);
		if (result === undefined && typeof ctx.ui.select === "function") {
			result = await runRpcFallback(ctx, questions);
		}
		return result;
	}
	if (typeof ctx.ui.select === "function") {
		return runRpcFallback(ctx, questions);
	}
	return undefined;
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
				? await ctx.ui.custom<string | null>((tui, theme, _kb, done) =>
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

	pi.sendUserMessage(formatInterviewPrompt(outcome.topic, outcome.result));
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
			const result = await openAskQuestionsDialog(ctx, questions, { delegatedLabel });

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
