import test from "node:test";
import { assert } from "../helpers/check.ts";
import { suggestCompat, detectRejectedCompatField, parseMeta, parseModelMeta, contextWindowAccepted, mergeMeta, buildCatalogIndex, findMetaForId, isEffortProbeable, thinkingPayload, carriesRemap, buildEffortMap, probeEffort } from "../../lib/compat.ts";

test("lib/compat.ts self-check", async () => {
	const base = { provider: "r", id: "m", api: "openai-completions", baseUrl: "https://relay.x/v1" };
	assert(suggestCompat(base).supportsLongCacheRetention === false, "a third-party relay declares retention false");
	assert(suggestCompat(base).sendSessionAffinityHeaders === true, "an openai-compatible relay gets affinity headers");
	assert(suggestCompat({ ...base, baseUrl: "https://api.openai.com/v1" }).supportsLongCacheRetention === true, "official OpenAI keeps long retention");
	assert(suggestCompat({ ...base, reasoning: true }).supportsDeveloperRole === false, "a reasoning model on a relay opts out of the developer role");
	assert(suggestCompat({ ...base, reasoning: true, compat: { supportsDeveloperRole: true } }).supportsDeveloperRole === undefined, "an explicit value is never overwritten");
	assert(suggestCompat({ ...base, id: "deepseek-v4" }).thinkingFormat === "deepseek", "a deepseek id gets the deepseek thinking format");
	assert(suggestCompat({ ...base, id: "deepseek-v4", compat: { thinkingFormat: "openai" } }).thinkingFormat === undefined, "an explicit thinkingFormat on a deepseek id is never overwritten");
	assert(suggestCompat({ ...base, id: "deepseek-v4", compat: { thinkingFormat: "openai" } }).requiresReasoningContentOnAssistantMessages === undefined, "an explicit non-deepseek thinkingFormat keeps deepseek replay compat off");
	assert(suggestCompat({ ...base, id: "deepseek-v4", compat: { requiresReasoningContentOnAssistantMessages: false } }).requiresReasoningContentOnAssistantMessages === undefined, "an explicit false replay flag on a deepseek id is never overwritten");
	assert(suggestCompat({ ...base, api: "anthropic-messages", id: "claude-opus-4-6" }).forceAdaptiveThinking === true, "Opus 4.6 needs adaptive thinking");
	assert(suggestCompat({ ...base, id: "claude-sonnet-4-5" }).cacheControlFormat === "anthropic", "Claude on a proxy gets anthropic cache control");
	assert(suggestCompat({ ...base, provider: "llama.cpp", compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, supportsUsageInStreaming: false, supportsStrictMode: false, maxTokensField: "max_tokens" } }).sendSessionAffinityHeaders === undefined, "pi's built-in llama.cpp is left alone");

	const meta = parseModelMeta({ data: [{ id: "a", context_length: 1_000_000, max_output_tokens: 64_000 }, { id: "b", max_model_len: 262_144, max_tokens: 262_144 }] });
	assert(meta.get("a")?.contextWindow === 1_000_000 && meta.get("a")?.maxTokens === 64_000, "a catalog entry yields window and cap");
	assert(meta.get("b")?.maxTokens === undefined, "a max_tokens equal to the window is not an output cap");
	assert(parseModelMeta({ models: [{ name: "models/gemini-x", context_window: 128_000 }] }).get("gemini-x")?.contextWindow === 128_000, "a gemini-shaped list parses too");
	assert(contextWindowAccepted(1_048_576, 131_072), "growth is accepted");
	assert(!contextWindowAccepted(8192, 1_000_000), "a per-request number is rejected");
	assert(mergeMeta({ maxTokens: 4096 }, { maxTokens: 8192 }).maxTokens === 8192, "an output cap only grows");
	assert(mergeMeta({ contextWindow: 1024 }, { maxTokens: 8192 }).maxTokens === 1024, "a cap above the window clamps to the window");
	assert(mergeMeta({ contextWindow: 200_000 }, { contextWindow: 4096, maxTokens: 32_000 }).maxTokens === 32_000, "a rejected anomaly window does not clamp maxTokens");

	// Nested shapes (Gemini inputTokenLimit, OpenRouter top_provider, models.dev limit) and fallback index.
	assert(parseMeta({ inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 }).contextWindow === 1_048_576, "gemini inputTokenLimit parses");
	assert(parseMeta({ top_provider: { context_length: 200_000, max_completion_tokens: 16_384 } }).contextWindow === 200_000, "nested top_provider parses");
	assert(parseMeta({ limit: { context: 262_144, output: 32_768 } }).maxTokens === 32_768, "nested limit.context/output parses");
	const idx = buildCatalogIndex([
		["z-ai/glm-5.3-flash", { contextWindow: 1_000_000, maxTokens: 131_072 }],
		["qwen/qwen3.8-27b", { contextWindow: 262_144, maxTokens: 32_768 }],
	]);
	assert(findMetaForId("zai-org/GLM-5.3-Flash", idx)?.contextWindow === 1_000_000, "vendor prefix difference still matches bare name");
	assert(findMetaForId("Qwen/Qwen3.8-27B-FP8", idx)?.contextWindow === 262_144, "quantization suffix strips for fallback lookup");

	assert(buildEffortMap([]) === undefined, "nothing answered writes nothing");
	const exact = buildEffortMap(["none", "low", "high", "max"])!;
	assert(exact.low === "low" && exact.high === "high" && exact.max === "max", "an accepted effort maps to itself");
	assert(exact.minimal === null && exact.medium === null && exact.xhigh === null, "a rejected effort is unsupported, never remapped");
	assert(exact.off === undefined, "off stays pi's call");
	assert(carriesRemap({ medium: "high" }) && carriesRemap({ low: null }) && !carriesRemap({ low: "low" }), "only a shaped map counts as deliberate");
	assert(thinkingPayload({ thinkingFormat: "zai" }, true)?.thinking !== undefined, "a channel that needs a thinking block gets one");
	assert(isEffortProbeable({ ...base, reasoning: true }), "a reasoning model on a relay is probeable");
	assert(!isEffortProbeable({ ...base, reasoning: true, baseUrl: "https://api.openai.com/v1" }), "a first-party API is not probed");
	assert(!isEffortProbeable({ ...base, reasoning: true, compat: { supportsReasoningEffort: false } }), "a channel that sends no effort is not probed");

	// The probe loop itself: a channel that takes none/minimal/low/high and 400s medium.
	const fakeFetch = (async (_url: string, init?: { body?: string }) => {
		const level = JSON.parse(init?.body ?? "{}").reasoning_effort as string;
		const ok = ["none", "minimal", "low", "high"].includes(level);
		return { status: ok ? 200 : 400, text: async () => (ok ? "" : "invalid reasoning_effort") };
	}) as unknown as typeof fetch;
	const supported = await probeEffort({ ...base, id: "relay-model", reasoning: true }, { baseUrl: base.baseUrl, fetchImpl: fakeFetch });
	assert(supported.join() === "none,minimal,low,high", "the probe reports exactly the accepted levels");
	assert(buildEffortMap(supported)?.medium === null, "a rejected level is not offered");
	const deadFetch = (async () => ({ status: 401, text: async () => "unauthorized" })) as unknown as typeof fetch;
	assert((await probeEffort({ ...base, reasoning: true }, { baseUrl: base.baseUrl, fetchImpl: deadFetch })).length === 0, "a credential failure answers nothing, so nothing is written");

	// Reactive field-rejection detection across provider 400 formats.
	assert(
		detectRejectedCompatField('400: {"message":"The request contains an unsupported or invalid field (HTTP 400, invalid_request)","type":"invalid_request_error","param":"prompt_cache_key"}') === "prompt_cache_key",
		"JSON param prompt_cache_key rejection is detected",
	);
	assert(
		detectRejectedCompatField("400 Bad Request: Unknown parameter: 'prompt_cache_key'") === "prompt_cache_key",
		"unstructured unknown prompt_cache_key rejection is detected",
	);
	assert(
		detectRejectedCompatField('400: {"message":"The request contains an unsupported or invalid field (HTTP 400, invalid_request)","type":"invalid_request_error","param":"thinking"}') === "thinking",
		"JSON param thinking rejection is detected",
	);
	assert(
		detectRejectedCompatField("400: Unrecognized request argument supplied: thinking") === "thinking",
		"unstructured unrecognized thinking field is detected",
	);
	assert(
		detectRejectedCompatField('400: {"detail":[{"type":"extra_forbidden","loc":["body","thinking"],"msg":"Extra inputs are not permitted"}]}') === "thinking",
		"Pydantic extra_forbidden thinking field is detected",
	);
	assert(
		detectRejectedCompatField("400: 'thinking' is not supported") === "thinking",
		"quoted thinking unsupported message is detected",
	);
	// Negative cases: value/budget/level errors and non-400 errors must never trigger field opt-outs.
	assert(detectRejectedCompatField("400 invalid reasoning_effort: medium") === undefined, "an effort value rejection is not a compat field rejection");
	assert(detectRejectedCompatField('400: {"message":"thinking.budget_tokens must be >= 1024","param":"thinking"}') === undefined, "a thinking budget error is not a field rejection");
	assert(detectRejectedCompatField('400: {"message":"thinking level xhigh is not supported","param":"thinking"}') === undefined, "a thinking level error is not a field rejection");
	assert(detectRejectedCompatField("400 bad request: context too long") === undefined, "a context-length 400 is ignored");
	assert(detectRejectedCompatField("429 rate_limit_exceeded: prompt_cache_key unsupported") === undefined, "a non-400 status is never treated as a field rejection");
	assert(detectRejectedCompatField("401 unauthorized") === undefined, "an auth failure is ignored");
});
