/**
 * Pure core for `ask_user_question`: schema, validation, config persistence,
 * smart question-delegation prompt/parser, and answer envelope formatting.
 *
 * Kept free of TUI and Pi runtime side effects so unit tests exercise every
 * branch directly without mocking terminal streams.
 */
import { Type, type Static } from "typebox";
import { ASK_MODE_KEY, ASK_MODEL_KEY, ASK_THINKING_KEY, loadChoice, loadSetting, saveChoice } from "./preset-store.ts";

export const ASK_TOOL_NAME = "ask_user_question";

export const MAX_QUESTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const MAX_HEADER_LENGTH = 16;
export const MAX_LABEL_LENGTH = 60;

export const CUSTOM_ROW_LABEL = "Type something.";
export const RESERVED_LABELS = ["Other", CUSTOM_ROW_LABEL, "Next"] as const;
const RESERVED_LABEL_SET: ReadonlySet<string> = new Set(RESERVED_LABELS.map((s) => s.toLowerCase()));

/**
 * Custom-model delegation mode:
 * - `Off`: show the active model's questions directly (no extra model call).
 * - `Refine`: audit & sharpen drafted `questions` via the configured model.
 * - `Hybrid` (default): both Refine drafted `questions` AND Author from scratch
 *   when the active model supplies only `goal`/`context`/`ambiguities`.
 */
export const ASK_MODE_CHOICES = ["Hybrid", "Refine", "Off"] as const;
export type AskMode = (typeof ASK_MODE_CHOICES)[number];
export const DEFAULT_ASK_MODE: AskMode = "Hybrid";

export const ASK_THINKING_CHOICES = ["off", "low", "medium", "high"] as const;
export type AskThinking = (typeof ASK_THINKING_CHOICES)[number];
export const DEFAULT_ASK_THINKING: AskThinking = "low";

/** Empty string means "use the session's active model (no delegation)". */
export const DEFAULT_ASK_MODEL = "";

export function activeAskMode(): AskMode {
	return loadChoice(ASK_MODE_KEY, ASK_MODE_CHOICES) ?? DEFAULT_ASK_MODE;
}

export function setAskMode(mode: AskMode): void {
	saveChoice(ASK_MODE_KEY, mode);
}

export function activeAskThinking(): AskThinking {
	return loadChoice(ASK_THINKING_KEY, ASK_THINKING_CHOICES) ?? DEFAULT_ASK_THINKING;
}

export function setAskThinking(level: AskThinking): void {
	saveChoice(ASK_THINKING_KEY, level);
}

/** Stored as `"provider/modelId"` or `""` (active session model). */
export function activeAskModel(): string {
	const raw = loadSetting(ASK_MODEL_KEY);
	return typeof raw === "string" ? raw.trim() : DEFAULT_ASK_MODEL;
}

export function setAskModel(spec: string): void {
	saveChoice(ASK_MODEL_KEY, spec.trim());
}

/** Parse `"provider/modelId"` into its components; returns null for empty/malformed specs. */
export function parseModelSpec(spec: string): { provider: string; modelId: string } | null {
	const trimmed = spec.trim();
	if (!trimmed) return null;
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return null;
	const provider = trimmed.slice(0, slash).trim();
	const modelId = trimmed.slice(slash + 1).trim();
	if (!provider || !modelId) return null;
	return { provider, modelId };
}

// ---------------------------------------------------------------------------
// Tool parameter schema
// ---------------------------------------------------------------------------

export const OptionSchema = Type.Object({
	label: Type.String({
		maxLength: MAX_LABEL_LENGTH,
		description: `Concise option label (1-5 words, max ${MAX_LABEL_LENGTH} chars). Put the recommended option first and append "(Recommended)".`,
	}),
	description: Type.String({
		description: "Concrete explanation of what this option means and its key trade-off or consequence.",
	}),
	preview: Type.Optional(
		Type.String({
			description:
				"Optional markdown snippet (ASCII mockup, code, schema, config) rendered beside the option list. Single-select only; omit when labels/descriptions suffice.",
		}),
	),
});

export const QuestionSchema = Type.Object({
	question: Type.String({
		description: "Clear, decision-focused question ending with '?'.",
	}),
	header: Type.String({
		maxLength: MAX_HEADER_LENGTH,
		description: `Short tab chip (max ${MAX_HEADER_LENGTH} chars), e.g. "Storage", "Auth", "Layout".`,
	}),
	options: Type.Array(OptionSchema, {
		minItems: MIN_OPTIONS,
		maxItems: MAX_OPTIONS,
		description: `2-4 distinct choices. Do NOT include "Other" or "${CUSTOM_ROW_LABEL}" — custom input is appended automatically.`,
	}),
	multiSelect: Type.Optional(
		Type.Boolean({
			default: false,
			description: "Set true when the user can pick multiple non-exclusive options.",
		}),
	),
});

export const AskUserParamsSchema = Type.Object({
	questions: Type.Optional(
		Type.Array(QuestionSchema, {
			minItems: 1,
			maxItems: MAX_QUESTIONS,
			description:
				"1-4 structured questions to ask the user. Required when no custom question model is configured, or as a draft for the custom model to audit and sharpen.",
		}),
	),
	goal: Type.Optional(
		Type.String({
			description:
				"Short statement of what the user is trying to achieve (used when delegating question authoring to a custom flagship model).",
		}),
	),
	context: Type.Optional(
		Type.String({
			description:
				"Relevant constraints, codebase facts, or ambiguity points so the question model asks only high-leverage questions.",
		}),
	),
	ambiguities: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			maxItems: 6,
			description:
				"Unresolved decisions that change the implementation. When a custom question model is active in Hybrid mode, you may pass goal + ambiguities without authoring full options.",
		}),
	),
});

export type OptionData = Static<typeof OptionSchema>;
export type QuestionData = Static<typeof QuestionSchema>;
export type AskUserParams = Static<typeof AskUserParamsSchema>;

export interface NormalizedQuestions {
	questions: QuestionData[];
}

export interface QuestionAnswer {
	questionIndex: number;
	question: string;
	kind: "option" | "custom" | "multi";
	answer: string | null;
	selected?: string[];
	preview?: string;
}

export interface QuestionnaireResult {
	answers: QuestionAnswer[];
	cancelled: boolean;
	unanswered?: number[];
	delegatedModel?: string;
	delegatedAction?: "refined" | "authored" | "fallback";
	error?: string;
}

// ---------------------------------------------------------------------------
// Tool prompt copy
// ---------------------------------------------------------------------------

export const ASK_PROMPT_SNIPPET =
	"Ask the user 1-4 structured, decision-focused questions (2-4 options each) when requirements are genuinely ambiguous";

export const ASK_PROMPT_GUIDELINES: string[] = [
	"Use ask_user_question when unresolved decisions meaningfully change implementation or when stopping for user confirmation — never for facts you can verify in the repo or routine steps you can execute directly.",
	`Provide 1-${MAX_QUESTIONS} questions with ${MIN_OPTIONS}-${MAX_OPTIONS} concrete options each (or pass goal + ambiguities when delegating to a configured question model). Put the best default first with "(Recommended)" and state the real trade-off in description.`,
	`Never author "Other" or "${CUSTOM_ROW_LABEL}" options — a custom free-text row is appended automatically. Use preview (markdown) only when visual/code comparison clarifies the choice (single-select only).`,
	"Group all clarifying questions into one ask_user_question call instead of stacking multiple back-to-back calls.",
];

export const ASK_TOOL_DESCRIPTION = `Ask the user 1-4 structured questions to resolve high-leverage ambiguities before acting.

When to call:
- Requirements have 2+ interpretations that produce materially different code, UX, or architecture.
- Scope, trade-offs, or breaking choices need explicit user sign-off.

When NOT to call:
- Facts can be verified by reading files or running a quick check.
- Only one sensible default exists.

Guidelines:
- Each question needs 2-4 distinct options with a concise label (<=60 chars) and concrete trade-off description.
- Place your recommended option first and append "(Recommended)" to its label.
- Do NOT author "Other" or "${CUSTOM_ROW_LABEL}" — custom text entry is added automatically.
- Use optional \`preview\` (ASCII layout, snippet, schema) on single-select options only when visual comparison helps.
- If a custom flagship question model is configured in /arnative (Hybrid mode), you may pass either drafted \`questions\` (to audit and upgrade) or lightweight \`goal\` + \`ambiguities\` (to author from scratch).`;

// ---------------------------------------------------------------------------
// Normalization & validation
// ---------------------------------------------------------------------------

const normalizeText = (value: string): string => value.replace(/\r\n/g, "\n").replace(/\r/g, "").trim();

const truncate = (value: string, max: number): string =>
	value.length <= max ? value : `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`;

/** Undo double-encoded JSON strings some smaller models emit for nested arrays/objects,
 *  and trim/cap `header` and `option.label` lengths before TypeBox schema validation so
 *  minor LLM length slips never drop the dialog before `execute()` runs. */
export function prepareAskArguments(raw: unknown): unknown {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
	const obj = { ...(raw as Record<string, unknown>) };
	for (const key of ["questions", "ambiguities"] as const) {
		if (typeof obj[key] === "string") {
			try {
				const parsed = JSON.parse(obj[key] as string);
				if (Array.isArray(parsed)) obj[key] = parsed;
			} catch {
				// Leave untouched for schema validation to report cleanly.
			}
		}
	}
	if (Array.isArray(obj.questions)) {
		obj.questions = obj.questions.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const rec = { ...(entry as Record<string, unknown>) };
			if (typeof rec.header === "string") {
				rec.header = truncate(normalizeText(rec.header), MAX_HEADER_LENGTH);
			}
			if (Array.isArray(rec.options)) {
				rec.options = rec.options.map((opt) => {
					if (!opt || typeof opt !== "object" || Array.isArray(opt)) return opt;
					const o = { ...(opt as Record<string, unknown>) };
					if (typeof o.label === "string") {
						o.label = truncate(normalizeText(o.label), MAX_LABEL_LENGTH);
					}
					return o;
				});
			}
			return rec;
		});
	}
	return obj;
}

export function normalizeQuestion(q: QuestionData): QuestionData {
	const multiSelect = Boolean(q.multiSelect);
	const options: OptionData[] = q.options.map((o) => {
		const preview = !multiSelect && typeof o.preview === "string" && normalizeText(o.preview).length > 0
			? o.preview.replace(/\r\n/g, "\n").replace(/\r/g, "").trimEnd()
			: undefined;
		return {
			label: normalizeText(o.label),
			description: normalizeText(o.description),
			...(preview ? { preview } : {}),
		};
	});
	return {
		question: normalizeText(q.question),
		header: normalizeText(q.header),
		options,
		multiSelect,
	};
}

export function normalizeQuestions(questions: readonly QuestionData[]): QuestionData[] {
	return questions.map(normalizeQuestion);
}

/**
 * Coerce a model-generated question array into valid bounds (trim/dedupe/cap) so
 * minor LLM slips (e.g. a 19-char header or trailing "Other" option) never waste
 * a flagship round-trip. Returns null if fewer than 1 usable question remains.
 */
export function sanitizeDelegatedQuestions(raw: unknown): QuestionData[] | null {
	if (!Array.isArray(raw)) return null;
	const out: QuestionData[] = [];
	const seenQ = new Set<string>();
	for (const entry of raw) {
		if (out.length >= MAX_QUESTIONS) break;
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		const question = typeof rec.question === "string" ? normalizeText(rec.question) : "";
		if (!question || seenQ.has(question.toLowerCase())) continue;
		const rawHeader = typeof rec.header === "string" ? normalizeText(rec.header) : "";
		const header = truncate(rawHeader || `Q${out.length + 1}`, MAX_HEADER_LENGTH);
		const multiSelect = Boolean(rec.multiSelect);
		if (!Array.isArray(rec.options)) continue;

		const options: OptionData[] = [];
		const seenLabels = new Set<string>();
		for (const rawOpt of rec.options) {
			if (options.length >= MAX_OPTIONS) break;
			if (!rawOpt || typeof rawOpt !== "object") continue;
			const o = rawOpt as Record<string, unknown>;
			const rawLabel = typeof o.label === "string" ? normalizeText(o.label) : "";
			if (!rawLabel) continue;
			const label = truncate(rawLabel, MAX_LABEL_LENGTH);
			const key = label.toLowerCase();
			if (RESERVED_LABEL_SET.has(key) || seenLabels.has(key)) continue;
			const description = typeof o.description === "string" ? normalizeText(o.description) : "";
			const rawPreview = typeof o.preview === "string" ? o.preview.replace(/\r\n/g, "\n").replace(/\r/g, "").trimEnd() : "";
			options.push({
				label,
				description: description || label,
				...(!multiSelect && rawPreview ? { preview: rawPreview } : {}),
			});
			seenLabels.add(key);
		}
		if (options.length < MIN_OPTIONS) continue;
		seenQ.add(question.toLowerCase());
		out.push({ question, header, options, multiSelect });
	}
	return out.length > 0 ? out : null;
}

export type ValidationResult = { ok: true } | { ok: false; error: string; message: string };

export function validateQuestions(questions: readonly QuestionData[]): ValidationResult {
	if (questions.length === 0) {
		return { ok: false, error: "no_questions", message: "Error: At least one question is required." };
	}
	if (questions.length > MAX_QUESTIONS) {
		return { ok: false, error: "too_many_questions", message: `Error: At most ${MAX_QUESTIONS} questions are allowed.` };
	}
	const seenQuestions = new Set<string>();
	for (const q of questions) {
		if (!q.question) {
			return { ok: false, error: "empty_question", message: "Error: Question text must not be empty." };
		}
		const qKey = q.question.toLowerCase();
		if (seenQuestions.has(qKey)) {
			return { ok: false, error: "duplicate_question", message: "Error: Question text must be unique." };
		}
		seenQuestions.add(qKey);
		if (!q.header || q.header.length > MAX_HEADER_LENGTH) {
			return { ok: false, error: "invalid_header", message: `Error: Header must be 1-${MAX_HEADER_LENGTH} characters.` };
		}
		if (q.options.length < MIN_OPTIONS || q.options.length > MAX_OPTIONS) {
			return {
				ok: false,
				error: "invalid_option_count",
				message: `Error: Each question requires ${MIN_OPTIONS}-${MAX_OPTIONS} options.`,
			};
		}
		const seenLabels = new Set<string>();
		for (const o of q.options) {
			if (!o.label || o.label.length > MAX_LABEL_LENGTH) {
				return { ok: false, error: "invalid_label", message: `Error: Option label must be 1-${MAX_LABEL_LENGTH} characters.` };
			}
			const lKey = o.label.toLowerCase();
			if (RESERVED_LABEL_SET.has(lKey)) {
				return {
					ok: false,
					error: "reserved_label",
					message: `Error: Option label "${o.label}" is reserved (${RESERVED_LABELS.join(", ")}).`,
				};
			}
			if (seenLabels.has(lKey)) {
				return { ok: false, error: "duplicate_option_label", message: "Error: Option labels must be unique within a question." };
			}
			seenLabels.add(lKey);
		}
	}
	return { ok: true };
}

// ---------------------------------------------------------------------------
// Smart question delegation (rubric prompt, context slice, JSON extraction)
// ---------------------------------------------------------------------------

export interface SessionSnippet {
	lastUserMessage: string;
	recentTurns: string[];
}

const MAX_SNIPPET_CHARS = 3_600;
const MAX_TURN_CHARS = 700;

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: unknown; text?: unknown };
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		}
	}
	return parts.join("\n").trim();
}

/**
 * Pull a compact, token-efficient slice of the active session branch so the custom
 * question model understands intent and user language without shipping full tool dumps.
 */
export function extractSessionSnippet(entries: readonly unknown[]): SessionSnippet {
	const turns: { role: "user" | "assistant" | "summary"; text: string }[] = [];
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as Record<string, unknown>;
		if (e.type === "compaction" && typeof e.summary === "string" && e.summary.trim()) {
			turns.push({ role: "summary", text: e.summary.trim() });
			continue;
		}
		const msg = (e.type === "message" ? e.message : e) as Record<string, unknown> | undefined;
		if (!msg || typeof msg !== "object") continue;
		const role = msg.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = extractTextFromContent(msg.content);
		if (!text) continue;
		turns.push({ role, text });
	}

	let lastUserMessage = "";
	for (let i = turns.length - 1; i >= 0; i--) {
		if (turns[i]!.role === "user") {
			lastUserMessage = truncate(turns[i]!.text, 1_200);
			break;
		}
	}

	const picked: string[] = [];
	let budget = MAX_SNIPPET_CHARS;
	for (let i = turns.length - 1; i >= 0 && picked.length < 6; i--) {
		const item = turns[i]!;
		const clipped = truncate(item.text, MAX_TURN_CHARS);
		const line = `[${item.role}] ${clipped}`;
		if (line.length > budget && picked.length > 0) break;
		picked.unshift(line);
		budget -= line.length;
	}

	return { lastUserMessage, recentTurns: picked };
}

export const SMART_QUESTION_SYSTEM_PROMPT = `You are a Principal Engineering Question Architect helping a coding agent clarify ambiguous requirements before executing.

Return ONLY a valid JSON object matching:
{
  "questions": [
    {
      "header": "<=16 chars tab chip",
      "question": "Clear, concrete decision question ending with '?'",
      "multiSelect": false,
      "options": [
        {
          "label": "Concise choice (1-5 words, <=60 chars) — first option ends with ' (Recommended)' when a clear best default exists",
          "description": "Concrete consequence, trade-off, or scope impact (1 short sentence).",
          "preview": "Optional compact markdown/ASCII/code snippet ONLY when visual comparison clarifies the choice (single-select only)"
        }
      ]
    }
  ]
}

Quality rubric (strictly enforce):
1. High-leverage only: ask ONLY decisions that materially change code, UX, architecture, or scope. Drop trivial, redundant, or already-answered questions. Prefer 1-3 sharp questions over 4 padded ones (max 4).
2. Mutually exclusive & concrete options: 2-4 options per question. Every description must state a real trade-off or consequence — never vague filler like "Standard approach".
3. Recommend the best default: put the strongest pragmatic default first and append "(Recommended)" to its label.
4. No reserved labels: NEVER include "Other", "Type something.", or "Next" — the UI appends custom text input automatically.
5. Smart preview: include \`preview\` only when contrasting concrete layouts, schemas, APIs, or code shapes (never on multiSelect).
6. Match the user's language: write questions, headers, labels, and descriptions in the same language as the user's latest message, while keeping code, file paths, commands, and technical terms verbatim in English.
7. Output raw JSON only — no prose before or after.`;

export function buildDelegationUserPrompt(
	action: "refine" | "author",
	params: AskUserParams,
	snippet: SessionSnippet,
): string {
	const sections: string[] = [];
	if (snippet.recentTurns.length > 0) {
		sections.push(`## Recent conversation\n${snippet.recentTurns.join("\n\n")}`);
	}
	if (params.goal?.trim()) {
		sections.push(`## Goal\n${params.goal.trim()}`);
	}
	if (params.context?.trim()) {
		sections.push(`## Additional context\n${params.context.trim()}`);
	}
	if (params.ambiguities && params.ambiguities.length > 0) {
		sections.push(`## Unresolved ambiguities\n${params.ambiguities.map((a, i) => `${i + 1}. ${a.trim()}`).join("\n")}`);
	}
	if (action === "refine" && params.questions && params.questions.length > 0) {
		sections.push(
			`## Draft questions from active model (audit, deduplicate, sharpen trade-offs, fix formatting)\n${JSON.stringify(
				{ questions: params.questions },
				null,
				2,
			)}`,
		);
	}
	sections.push(
		action === "refine"
			? "Task: Upgrade the draft questions against the rubric. Remove weak/redundant questions, tighten labels/headers, sharpen trade-offs, and match the user's language."
			: "Task: Author 1-4 high-leverage structured questions resolving the ambiguities above, matching the user's language.",
	);
	return sections.join("\n\n");
}

/** Extract JSON object from raw model output (handles optional markdown code fences or leading text). */
export function parseDelegatedResponse(text: string): QuestionData[] | null {
	const trimmed = text.trim();
	if (!trimmed) return null;

	const candidates: string[] = [trimmed];
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced?.[1]) candidates.unshift(fenced[1].trim());

	const firstBrace = trimmed.indexOf("{");
	const lastBrace = trimmed.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
	}

	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as unknown;
			if (Array.isArray(parsed)) {
				const sanitized = sanitizeDelegatedQuestions(parsed);
				if (sanitized) return sanitized;
			} else if (parsed && typeof parsed === "object" && "questions" in parsed) {
				const sanitized = sanitizeDelegatedQuestions((parsed as { questions: unknown }).questions);
				if (sanitized) return sanitized;
			}
		} catch {
			// Try next candidate
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Response envelope formatting
// ---------------------------------------------------------------------------

export const DECLINE_MESSAGE = "User declined to answer questions";
export const ENVELOPE_PREFIX = "User has answered your questions:";
export const ENVELOPE_SUFFIX = "You can now continue with the user's answers in mind.";

export function formatAnswerValue(a: QuestionAnswer): string {
	if (a.kind === "multi") {
		const parts = [...(a.selected ?? [])];
		if (a.answer && a.answer.trim()) parts.push(a.answer.trim());
		return parts.join(", ");
	}
	return a.answer ?? "";
}

/** Format interview answers as Markdown bullets, including any chosen preview block. */
export function formatAnswerBullets(result: QuestionnaireResult): string[] {
	return result.answers
		.map((a) => {
			const value = formatAnswerValue(a);
			if (!value) return null;
			const preview = a.preview
				? `\n  Selected preview:\n${a.preview.split("\n").map((l) => `    ${l}`).join("\n")}`
				: "";
			return `- **${a.question}** ${value}${preview}`;
		})
		.filter((line): line is string => line !== null);
}

export function buildQuestionnaireResponse(
	result: QuestionnaireResult | null | undefined,
	questions: readonly QuestionData[],
): { content: [{ type: "text"; text: string }]; details: QuestionnaireResult } {
	if (!result || result.cancelled) {
		const details: QuestionnaireResult = {
			answers: result?.answers ?? [],
			cancelled: true,
			...(result?.delegatedModel ? { delegatedModel: result.delegatedModel } : {}),
			...(result?.delegatedAction ? { delegatedAction: result.delegatedAction } : {}),
			...(result?.error ? { error: result.error } : {}),
		};
		return {
			content: [{ type: "text", text: DECLINE_MESSAGE }],
			details,
		};
	}

	const segments: string[] = [];
	const unanswered: number[] = [];
	for (let i = 0; i < questions.length; i++) {
		const a = result.answers.find((x) => x.questionIndex === i);
		if (!a) {
			unanswered.push(i);
			continue;
		}
		const val = formatAnswerValue(a);
		if (!val) {
			unanswered.push(i);
			continue;
		}
		const parts = [`"${a.question}"="${val}"`];
		if (a.preview && a.preview.length > 0) parts.push(`selected preview: ${a.preview}`);
		segments.push(`${parts.join(". ")}.`);
	}

	if (segments.length === 0) {
		return {
			content: [{ type: "text", text: DECLINE_MESSAGE }],
			details: { ...result, cancelled: true },
		};
	}

	if (unanswered.length > 0) {
		const names = unanswered.map((i) => `"${questions[i]?.question ?? ""}"`).join(", ");
		segments.push(`unanswered: ${names}.`);
	}

	const details: QuestionnaireResult = {
		...result,
		...(unanswered.length > 0 ? { unanswered } : {}),
	};

	return {
		content: [{ type: "text", text: `${ENVELOPE_PREFIX} ${segments.join(" ")} ${ENVELOPE_SUFFIX}` }],
		details,
	};
}
