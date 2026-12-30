import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert } from "../helpers/check.ts";
import { resetPresetCache } from "../../lib/preset-store.ts";
import { setModelHeal } from "../../lib/model-heal.ts";
import registerModelHeal, { depsFor, isRejectedParam, isEffortRejection, healAllowed, deferNotice } from "../../lib/features/model-heal.ts";

test("lib/features/model-heal.ts self-check", async () => {
	assert(isRejectedParam({ role: "assistant", provider: "r", model: "m", errorMessage: "400 invalid reasoning_effort" }), "a rejected effort triggers a re-probe");
	assert(!isRejectedParam({ role: "assistant", provider: "r", model: "m", errorMessage: "401 unauthorized" }), "an auth failure costs no probe");
	assert(!isRejectedParam({ role: "user", provider: "r", model: "m", errorMessage: "bad request" }), "only assistant messages count");
	assert(!isRejectedParam(undefined), "no message, no probe");
	assert(isEffortRejection({ role: "assistant", provider: "r", model: "m", errorMessage: "400 invalid reasoning_effort: medium" }), "an effort rejection drops the level");
	assert(!isEffortRejection({ role: "assistant", provider: "r", model: "m", errorMessage: "400 bad request: context too long" }), "a plain 400 keeps the map");
	assert(
		!isEffortRejection({
			role: "assistant",
			provider: "r",
			model: "m",
			errorMessage: '400: {"message":"The request contains an unsupported or invalid field","type":"invalid_request_error","param":"thinking"}',
		}),
		"a rejected thinking field is not misclassified as an effort-level rejection",
	);
	assert(
		!isEffortRejection({
			role: "assistant",
			provider: "r",
			model: "m",
			errorMessage: '400: {"message":"The request contains an unsupported or invalid field","type":"invalid_request_error","param":"prompt_cache_key"}',
		}),
		"a rejected prompt_cache_key field is not misclassified as an effort-level rejection",
	);
	assert(healAllowed("Flags", "Full", false) && healAllowed("Full", "Full", false), "Full runs every pass");
	assert(healAllowed("Flags", "Flags", false) && !healAllowed("Full", "Flags", false), "Flags runs only the offline pass");
	assert(!healAllowed("Flags", "Off", false) && !healAllowed("Full", "Off", false), "Off runs nothing");
	assert(!healAllowed("Flags", "Full", true) && !healAllowed("Flags", "Flags", true), "an installed pi-auto-compat owns the file");
	assert(deferNotice("Full", true) && deferNotice("Flags", true), "the hand-over notice shows while heal is wanted");
	assert(!deferNotice("Off", true) && !deferNotice("Full", false), "and stays quiet when Off or nothing to defer to");
	const owned = depsFor({ modelRegistry: { getAll: () => [{ provider: "x", id: "a" }, null], getRegisteredProviderConfig: (p: string) => (p === "ext" ? { refreshModels: () => [] } : undefined) } });
	assert(owned.models().length === 1, "non-object registry entries are dropped");
	assert(owned.ownsModels("ext") && !owned.ownsModels("x"), "an extension list with refreshModels owns its models");
	const throwing = depsFor({ modelRegistry: { getRegisteredProviderConfig: () => { throw new Error("stale"); } } });
	assert(!throwing.ownsModels("x") && throwing.models().length === 0, "a stale registry reads as empty");

	// End-to-end message_end reactive healing: runs in Flags mode too, writes to modelOverrides,
	// and never corrupts thinkingLevelMap when an endpoint rejects the `thinking` field.
	const dir = mkdtempSync(join(tmpdir(), "arnative-reactive-"));
	const prevDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	resetPresetCache();
	try {
		setModelHeal("Flags");
		const modelsFile = join(dir, "models.json");
		writeFileSync(
			modelsFile,
			JSON.stringify({
				providers: {
					gateway: {
						api: "openai-completions",
						baseUrl: "https://gw.example/v1",
						models: [{ id: "ds-1", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high" } }],
						modelOverrides: {
							"ds-1": { compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true } },
						},
					},
				},
			}),
		);
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const notices: string[] = [];
		const fakePi = {
			on: (event: string, handler: (...args: unknown[]) => unknown) => {
				handlers.set(event, handler);
			},
			registerCommand: () => {},
			setModel: async () => true,
			getThinkingLevel: () => "low",
			setThinkingLevel: () => {},
		} as unknown as Parameters<typeof registerModelHeal>[0];
		registerModelHeal(fakePi);

		const modelState = {
			provider: "gateway",
			id: "ds-1",
			api: "openai-completions",
			baseUrl: "https://gw.example/v1",
			reasoning: true,
			thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
			compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true } as Record<string, unknown>,
		};
		const ctx = {
			model: modelState,
			modelRegistry: {
				getAll: () => [modelState],
				refresh: async () => {},
				find: () => modelState,
				getRegisteredProviderConfig: () => undefined,
			},
			ui: { notify: (msg: string) => notices.push(msg) },
		};

		const onEnd = handlers.get("message_end")!;
		onEnd(
			{
				message: {
					role: "assistant",
					provider: "gateway",
					model: "ds-1",
					errorMessage: '400: {"message":"unsupported or invalid field","param":"prompt_cache_key"}',
				},
			},
			ctx,
		);
		let saved = JSON.parse(readFileSync(modelsFile, "utf8")) as { providers: { gateway: { models: Array<{ thinkingLevelMap: Record<string, unknown> }>; modelOverrides: Record<string, { compat: Record<string, unknown> }> } } };
		assert(saved.providers.gateway.modelOverrides["ds-1"]!.compat.promptCacheKeyMode === "disabled", "message_end in Flags mode disables unsupported prompt_cache_key");

		setModelHeal("Full");
		onEnd(
			{
				message: {
					role: "assistant",
					provider: "gateway",
					model: "ds-1",
					errorMessage: '400: {"message":"unsupported or invalid field","param":"thinking"}',
				},
			},
			ctx,
		);
		saved = JSON.parse(readFileSync(modelsFile, "utf8")) as typeof saved;
		assert(saved.providers.gateway.modelOverrides["ds-1"]!.compat.thinkingFormat === "openai", "message_end switches rejected thinking field to openai");
		assert(saved.providers.gateway.modelOverrides["ds-1"]!.compat.requiresReasoningContentOnAssistantMessages === false, "message_end clears deepseek replay flag on thinking rejection");
		assert(saved.providers.gateway.models[0]!.thinkingLevelMap.low === "low", "thinking field rejection in Full mode does not null out thinkingLevelMap.low");
	} finally {
		if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevDir;
		resetPresetCache();
		rmSync(dir, { recursive: true, force: true });
	}
});
