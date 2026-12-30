/**
 * Model heal: keep models.json correct without a command. Adopted from pi-auto-compat and
 * built on the rules in compat.ts (the same rules the provider wizard writes).
 *
 * Three passes, each a single synchronous read-modify-write of models.json so two passes
 * can never interleave:
 *   flags  - compat flags + a default thinkingLevelMap (offline, cheap, every trigger)
 *   meta   - contextWindow / maxTokens from each channel's GET /models (TTL-gated)
 *   effort - the reasoning_effort levels a relay accepts -> thinkingLevelMap (TTL-gated)
 *
 * A pass writes only a value that differs from what is stored, so a repeated trigger is a
 * no-op and an explicit user value (even `false`) is never overwritten: suggestCompat only
 * returns keys the merged model leaves undefined, and a network value the user has since
 * edited is remembered as manual and left alone.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { exec } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	buildEffortMap,
	carriesRemap,
	contextWindowAccepted,
	isEffortProbeable,
	isOpenAICompatible,
	parseModelMeta,
	probeEffort,
	suggestCompat,
	THINKING_LEVELS,
	type Compat,
	type CompatModel,
	type ModelMeta,
	type RejectedCompatField,
} from "./compat.ts";
import { loadChoice, saveChoice, writeJsonAtomicSync } from "./preset-store.ts";
import { levelToWire, loadModelsConfig, looseJsonParse, modelsPath, readAuthKey, saveModelsConfig, wireToLevel } from "./provider-store.ts";

// ------------------------------------------------------------- setting

export const MODEL_HEAL_CHOICES = ["Full", "Flags", "Off"] as const;
export type ModelHealChoice = (typeof MODEL_HEAL_CHOICES)[number];
export const MODEL_HEAL_KEY = "modelHeal";
const DEFAULT_MODEL_HEAL: ModelHealChoice = "Full";

export const activeModelHeal = (): ModelHealChoice => loadChoice(MODEL_HEAL_KEY, MODEL_HEAL_CHOICES) ?? DEFAULT_MODEL_HEAL;
export const setModelHeal = (choice: ModelHealChoice): void => saveChoice(MODEL_HEAL_KEY, choice);

/** pi-auto-compat writes the same file; two healers would double every backup and probe. */
export function autoCompatInstalled(): boolean {
	try {
		const settings = looseJsonParse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")) as { packages?: unknown };
		if (!Array.isArray(settings?.packages)) return false;
		return settings.packages.some((p) => String(typeof p === "string" ? p : ((p as { source?: unknown })?.source ?? "")).includes("pi-auto-compat"));
	} catch {
		return false;
	}
}

// --------------------------------------------------------------- types

export type RtModel = CompatModel & { provider: string; id: string; thinkingLevelMap?: unknown };
export type Obj = Record<string, unknown>;

/** What a pass needs from the running session; injected so the self-check runs offline. */
export interface HealDeps {
	/** Merged registry models (models.json + built-ins + extension providers). */
	models: () => RtModel[];
	/** True when an extension supplies the provider's model list: pi applies that list after
	 *  models.json, so only `modelOverrides` reaches the merged model. */
	ownsModels: (provider: string) => boolean;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
}

export interface HealResult {
	changed: boolean;
	detail: string[];
	errors: string[];
}

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const lower = (v: unknown): string => String(v ?? "").toLowerCase();
const modelKey = (provider: string, id: string): string => `${lower(provider)}\0${id}`;
const none = (): HealResult => ({ changed: false, detail: [], errors: [] });
const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The map a reasoning model gets when it declares none: pi's four named efforts as-is. */
export const DEFAULT_THINKING_MAP = { low: "low", medium: "medium", high: "high", xhigh: "xhigh" };

const HOUR_MS = 60 * 60 * 1000;
const META_FAILURE_TTL_MS = HOUR_MS;
const META_TIMEOUT_MS = 8000;
const META_MAX_BYTES = 2 * 1024 * 1024;
const EFFORT_FAILURE_TTL_MS = HOUR_MS;
const EFFORT_BUDGET_MS = 2 * 60 * 1000;

function groupByProvider(models: RtModel[]): Map<string, RtModel[]> {
	const out = new Map<string, RtModel[]>();
	for (const m of models) {
		if (!m?.provider || !m.id) continue;
		const list = out.get(lower(m.provider)) ?? [];
		list.push(m);
		out.set(lower(m.provider), list);
	}
	return out;
}

// ------------------------------------------------------------ models.json

let backedUp = false;

/** Read, mutate, write once. A corrupt models.json throws in the read and is never
 *  rewritten; the first write keeps one backup of the original file, never replaced later. */
function edit(mutate: (cfg: Obj) => string[]): HealResult {
	let cfg: unknown;
	try {
		cfg = loadModelsConfig();
	} catch (error) {
		return { changed: false, detail: [], errors: [`models.json unreadable, not touched: ${errText(error)}`] };
	}
	if (!isObj(cfg)) return none();
	if (!isObj(cfg.providers)) cfg.providers = {};
	const detail = mutate(cfg);
	if (detail.length === 0) return none();
	try {
		const path = modelsPath();
		if (!backedUp && existsSync(path)) {
			if (!existsSync(`${path}.bak-model-heal`)) copyFileSync(path, `${path}.bak-model-heal`);
			backedUp = true;
		}
		saveModelsConfig(cfg);
	} catch (error) {
		return { changed: false, detail: [], errors: [`write failed: ${errText(error)}`] };
	}
	return { changed: true, detail, errors: [] };
}

/** The pre-0.9.2 wizard pin: all seven levels present, one non-off level mapped to itself,
 *  the other six null. */
const isSinglePin = (map: unknown): boolean => {
	if (!isObj(map)) return false;
	const values = THINKING_LEVELS.map((l) => map[l]);
	if (values.some((v) => v === undefined)) return false;
	const live = THINKING_LEVELS.filter((l) => map[l] !== null);
	return live.length === 1 && live[0] !== "off" && map[live[0]!] === live[0];
};

const providersOf = (cfg: Obj): Record<string, Obj> => cfg.providers as Record<string, Obj>;

function providerEntry(cfg: Obj, provider: string): Obj {
	const providers = providersOf(cfg);
	if (!isObj(providers[provider])) providers[provider] = {};
	return providers[provider]!;
}

const modelEntryOf = (entry: Obj, id: string): Obj | undefined =>
	Array.isArray(entry.models) ? (entry.models as unknown[]).find((m): m is Obj => isObj(m) && String(m.id) === id) : undefined;

/** The layer a per-model value lands in: the stated models[] entry, else modelOverrides. */
function modelSlot(entry: Obj, id: string, owned: boolean): { slot: Obj; label: string } {
	const stated = owned ? undefined : modelEntryOf(entry, id);
	if (stated) return { slot: stated, label: `models[${id}]` };
	if (!isObj(entry.modelOverrides)) entry.modelOverrides = {};
	const overrides = entry.modelOverrides as Record<string, Obj>;
	if (!isObj(overrides[id])) overrides[id] = {};
	return { slot: overrides[id]!, label: `modelOverrides[${id}]` };
}

/** Assign the keys that differ; returns the ones written. */
function assignCompat(holder: Obj, values: Compat): string[] {
	const compat = isObj(holder.compat) ? holder.compat : {};
	const written = Object.keys(values).filter((k) => compat[k] !== values[k]);
	if (written.length === 0) return written;
	for (const k of written) compat[k] = values[k];
	holder.compat = compat;
	return written;
}

// ---------------------------------------------------------- pass: flags

/** The models a flags pass looks at: every model of a provider the user declared (or an
 *  extension owns), plus the active one - never an entry for each unused built-in. */
function flagTargets(deps: HealDeps, cfg: Obj, active?: RtModel): RtModel[] {
	const declared = new Set(Object.keys(providersOf(cfg)).map(lower));
	const seen = new Set<string>();
	const out: RtModel[] = [];
	for (const m of [...deps.models(), ...(active ? [active] : [])]) {
		if (!m?.provider || !m.id || seen.has(modelKey(m.provider, m.id))) continue;
		if (m !== active && !declared.has(lower(m.provider)) && !deps.ownsModels(m.provider)) continue;
		seen.add(modelKey(m.provider, m.id));
		out.push(m);
	}
	return out;
}

/**
 * Compat flags + default thinking maps. A flag goes to provider level only when every
 * sibling would get the identical value (or already has it) and no model layer states the
 * key, so a mixed provider (Claude next to GPT on one relay) keeps per-model flags with no
 * per-key rule list to maintain.
 */
export function healFlags(deps: HealDeps, only?: RtModel[], active?: RtModel): HealResult {
	return edit((cfg) => {
		const detail: string[] = [];
		for (const [provider, entry] of Object.entries(providersOf(cfg))) {
			if (!isObj(entry) || !Array.isArray(entry.models)) continue;
			for (const m of entry.models) {
				if (!isObj(m) || m.reasoning !== true) continue;
				// Before 0.9.2 the wizard pinned a level by nulling all six others, which pi reads as
				// unsupported: the model was stuck on that one level. Rewrite that exact shape as the
				// ceiling map the wizard writes now; any other map is the user's and stays.
				if (isSinglePin(m.thinkingLevelMap)) {
					m.thinkingLevelMap = levelToWire(wireToLevel(true, m.thinkingLevelMap)).thinkingLevelMap;
					detail.push(`${provider} models[${String(m.id)}]: thinkingLevelMap ceiling`);
					continue;
				}
				if (isObj(m.thinkingLevelMap) && Object.keys(m.thinkingLevelMap).length > 0) continue;
				m.thinkingLevelMap = { ...DEFAULT_THINKING_MAP };
				detail.push(`${provider} models[${String(m.id)}]: thinkingLevelMap`);
			}
		}

		const siblingsOf = groupByProvider(deps.models());
		for (const m of only ?? flagTargets(deps, cfg, active)) {
			const suggestion = suggestCompat(m);
			if (Object.keys(suggestion).length === 0) continue;
			const owned = deps.ownsModels(m.provider);
			const entry = providerEntry(cfg, m.provider);
			const stated = owned ? undefined : modelEntryOf(entry, m.id);
			const override = isObj(entry.modelOverrides) ? (entry.modelOverrides as Obj)[m.id] : undefined;
			const modelLayer = { ...(isObj(override) && isObj(override.compat) ? override.compat : {}), ...(stated && isObj(stated.compat) ? stated.compat : {}) };
			const siblings = siblingsOf.get(lower(m.provider)) ?? [m];

			const shared: Compat = {};
			const own: Compat = {};
			for (const [k, v] of Object.entries(suggestion)) {
				const fitsAll = siblings.every((s) => s.id === m.id || suggestCompat(s)[k] === v || s.compat?.[k] === v);
				if (!owned && !(k in modelLayer) && fitsAll) shared[k] = v;
				else own[k] = v;
			}
			const atProvider = assignCompat(entry, shared);
			if (atProvider.length) detail.push(`${m.provider}: compat += ${atProvider.join(", ")}`);
			if (Object.keys(own).length) {
				// Keep per-model compat in modelOverrides so external catalog syncs (e.g. Magpie)
				// rewriting models[] cannot strip healed flags and re-trigger heals.
				const { slot, label } = modelSlot(entry, m.id, true);
				const atModel = assignCompat(slot, own);
				if (atModel.length) detail.push(`${m.provider} ${label}: compat += ${atModel.join(", ")}`);
			}
		}
		return detail;
	});
}

// ---------------------------------------------------------------- state

export interface HealState {
	schema: 1;
	providers: Record<string, { signature: string; fetchedAt: number; failed?: boolean }>;
	sources: Record<string, { contextWindow?: number; maxTokens?: number; at: number }>;
	efforts: Record<string, { at: number; map: Record<string, string | null>; failed?: boolean; exact?: boolean }>;
}

const statePath = (): string => join(getAgentDir(), "arnative", "model-heal.json");
// pi-auto-compat's state has the same schema; seeding from it keeps its provenance, so a
// value the user edited by hand under the old package stays manual after the switch.
const legacyStatePath = (): string => join(getAgentDir(), "pi-auto-compat-sync.json");

function loadState(): HealState {
	for (const path of [statePath(), legacyStatePath()]) {
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<HealState>;
			if (raw?.schema === 1) return { schema: 1, providers: raw.providers ?? {}, sources: raw.sources ?? {}, efforts: raw.efforts ?? {} };
		} catch {
			// absent or unreadable: try the next, then start clean
		}
	}
	return { schema: 1, providers: {}, sources: {}, efforts: {} };
}

/** Writes only the sections a pass owns, merged onto a fresh read: meta and effort run
 *  concurrently, and a whole-object save from one would drop the other's stamps. */
function saveState(part: Partial<Omit<HealState, "schema">>): void {
	try {
		const state = { ...loadState(), ...part };
		writeJsonAtomicSync(statePath(), state);
	} catch {
		// best effort: a lost stamp only costs one extra request next run
	}
}

// ------------------------------------------------------------- channels

const SECRET_CMD_TIMEOUT_MS = 5_000;

/** A models.json apiKey: "$VAR" env, "!cmd" shell output, else the literal. */
async function resolveSecret(value: unknown, signal?: AbortSignal): Promise<string | undefined> {
	if (typeof value !== "string" || !value) return undefined;
	if (value.startsWith("$")) return process.env[value.slice(1)]?.trim() || undefined;
	if (value.startsWith("!")) {
		signal?.throwIfAborted();
		const command = value.slice(1);
		return await new Promise<string | undefined>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				fn();
			};
			const onAbort = (): void => {
				try {
					child.kill();
				} catch {
					// already exited
				}
				// Drop stdio refs so an aborted shell subchild cannot keep the event loop alive.
				child.stdout?.destroy();
				child.stderr?.destroy();
				child.unref();
				finish(() => reject(signal!.reason));
			};
			const child = exec(
				command,
				{ encoding: "utf8", timeout: SECRET_CMD_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true },
				(error, stdout) => {
					if (signal?.aborted) {
						finish(() => reject(signal.reason));
						return;
					}
					if (error) {
						finish(() => resolve(undefined));
						return;
					}
					finish(() => resolve(stdout.trim() || undefined));
				},
			);
			child.stdin?.end();
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}
	return value;
}

interface Channel {
	provider: string;
	baseUrl: string;
	api: string;
	// Resolved on first use, so a !cmd key never runs for a channel the TTL skips.
	key: (signal?: AbortSignal) => Promise<string | undefined>;
	headers: Record<string, string>;
	compat: Compat;
	ids: string[];
}

/** Every declared provider with a baseUrl. The key comes from auth.json (what /login and
 *  the wizard write) before models.json's apiKey. */
function channelsOf(cfg: Obj, deps: HealDeps): Channel[] {
	const byProvider = groupByProvider(deps.models());
	const out: Channel[] = [];
	for (const [provider, entry] of Object.entries(providersOf(cfg))) {
		if (!isObj(entry)) continue;
		const merged = byProvider.get(lower(provider)) ?? [];
		const baseUrl = typeof entry.baseUrl === "string" && entry.baseUrl ? entry.baseUrl : merged.find((m) => typeof m.baseUrl === "string" && m.baseUrl)?.baseUrl;
		if (typeof baseUrl !== "string" || !baseUrl) continue;
		const headers: Record<string, string> = {};
		if (isObj(entry.headers)) for (const [k, v] of Object.entries(entry.headers)) if (typeof v === "string") headers[k] = v;
		let key: { value: string | undefined } | undefined;
		const stated = Array.isArray(entry.models) ? (entry.models as unknown[]).flatMap((m) => (isObj(m) && m.id ? [String(m.id)] : [])) : [];
		out.push({
			provider,
			baseUrl,
			api: lower(entry.api ?? merged[0]?.api),
			key: async (signal?: AbortSignal) => {
				if (key) return key.value;
				const value = readAuthKey(provider) ?? (await resolveSecret(entry.apiKey, signal));
				key = { value };
				return value;
			},
			headers,
			compat: { ...(isObj(entry.compat) ? entry.compat : {}), ...(merged[0]?.compat ?? {}) },
			ids: [...new Set([...stated, ...merged.map((m) => m.id)])].sort(),
		});
	}
	return out;
}

async function fetchMeta(channel: Channel, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Map<string, ModelMeta>> {
	const headers: Record<string, string> = { accept: "application/json", "accept-encoding": "identity", ...channel.headers };
	const key = await channel.key(signal);
	if (key) headers.authorization = `Bearer ${key}`;
	const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]) : AbortSignal.timeout(META_TIMEOUT_MS);
	const response = await fetchImpl(`${channel.baseUrl.replace(/\/+$/, "")}/models`, { headers, signal: reqSignal });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const text = await response.text();
	if (text.length > META_MAX_BYTES) throw new Error("response too large");
	const body = JSON.parse(text) as unknown;
	return parseModelMeta(Array.isArray(body) ? { data: body } : body);
}

/** Read models.json for a network pass; a corrupt file is the flags pass's to report. */
function readForPass(): Obj | undefined {
	try {
		const cfg = loadModelsConfig();
		return isObj(cfg) && isObj(cfg.providers) ? cfg : undefined;
	} catch {
		return undefined;
	}
}

// ----------------------------------------------------------- pass: meta

let metaInFlight = false;

/** True when a channel's cached catalog still covers all current model ids at the same
 *  endpoint (or a failed fetch is still inside its 1h cooldown). */
function metaFresh(prev: HealState["providers"][string] | undefined, channel: Channel, signature: string, now: number): boolean {
	if (!prev) return false;
	if (prev.failed) return prev.signature === signature && now - prev.fetchedAt < META_FAILURE_TTL_MS;
	try {
		const parsed = JSON.parse(prev.signature) as { baseUrl?: string; ids?: string[] };
		if (parsed.baseUrl !== channel.baseUrl || !Array.isArray(parsed.ids)) return false;
		const known = new Set(parsed.ids);
		return channel.ids.every((id) => known.has(id));
	} catch {
		return false;
	}
}

/** contextWindow / maxTokens from each channel's catalog. A non-forced run skips a channel
 *  whose endpoint and current model ids are already cached locally, retrying failures after 1h. */
export async function healMeta(deps: HealDeps, force: boolean): Promise<HealResult> {
	if (metaInFlight) return none();
	metaInFlight = true;
	try {
		const cfg = readForPass();
		if (!cfg) return none();
		const state = loadState();
		const now = Date.now();
		const errors: string[] = [];
		const fetched = new Map<string, { meta: Map<string, ModelMeta>; signature: string }>();
		for (const channel of channelsOf(cfg, deps)) {
			deps.signal?.throwIfAborted();
			const signature = JSON.stringify({ baseUrl: channel.baseUrl, ids: channel.ids });
			const prev = state.providers[channel.provider];
			if (!force && metaFresh(prev, channel, signature, now)) continue;
			try {
				const meta = await fetchMeta(channel, deps.fetchImpl ?? fetch, deps.signal);
				deps.signal?.throwIfAborted();
				fetched.set(channel.provider, { meta, signature });
			} catch (error) {
				deps.signal?.throwIfAborted();
				errors.push(`${channel.provider}: ${errText(error)}`);
				state.providers[channel.provider] = { signature, fetchedAt: Date.now(), failed: true };
			}
		}
		// A failed endpoint needs a cooldown even when no catalog answered.
		if (errors.length > 0) saveState({ providers: state.providers });
		if (fetched.size === 0) return { changed: false, detail: [], errors };

		const byProvider = groupByProvider(deps.models());
		const result = edit((fresh) => {
			const detail: string[] = [];
			for (const [provider, { meta, signature }] of fetched) {
				const entry = providerEntry(fresh, provider);
				const owned = deps.ownsModels(provider);
				const loaded = new Set((byProvider.get(lower(provider)) ?? []).map((m) => m.id));
				for (const [id, fields] of meta) {
					// A catalog id pi never loaded is not a model the user runs: no entry for it.
					if (!loaded.has(id) && !modelEntryOf(entry, id)) continue;
					const { slot, label } = modelSlot(entry, id, owned);
					const key = modelKey(provider, id);
					const prev = state.sources[key];
					const curCtx = typeof slot.contextWindow === "number" ? slot.contextWindow : undefined;
					const curMax = typeof slot.maxTokens === "number" ? slot.maxTokens : undefined;
					// A value this pass wrote that no longer matches was edited by hand: manual from now on.
					const manualCtx = prev?.contextWindow !== undefined && curCtx !== prev.contextWindow;
					const manualMax = prev?.maxTokens !== undefined && curMax !== prev.maxTokens;
					const next = { at: Date.now(), contextWindow: prev?.contextWindow, maxTokens: prev?.maxTokens };

					if (fields.contextWindow !== undefined && !manualCtx && contextWindowAccepted(fields.contextWindow, curCtx)) {
						if (curCtx !== fields.contextWindow) {
							slot.contextWindow = fields.contextWindow;
							detail.push(`${provider} ${label}: contextWindow ${curCtx ?? "unset"} -> ${fields.contextWindow}`);
						}
						next.contextWindow = fields.contextWindow;
					}
					const window = typeof slot.contextWindow === "number" ? slot.contextWindow : undefined;
					if (fields.maxTokens !== undefined && !manualMax) {
						const cap = window !== undefined && fields.maxTokens > window ? window : fields.maxTokens;
						if (curMax === undefined || cap > curMax) {
							slot.maxTokens = cap;
							next.maxTokens = cap;
							detail.push(`${provider} ${label}: maxTokens ${curMax ?? "unset"} -> ${cap}`);
						}
					}
					// An override this pass created and left empty must not stay behind.
					if (Object.keys(slot).length === 0 && isObj(entry.modelOverrides)) delete (entry.modelOverrides as Obj)[id];
					if (next.contextWindow !== undefined || next.maxTokens !== undefined) state.sources[key] = next;
				}
				if (isObj(entry.modelOverrides) && Object.keys(entry.modelOverrides).length === 0) delete entry.modelOverrides;
				state.providers[provider] = { signature, fetchedAt: Date.now() };
			}
			return detail;
		});
		// fetchedAt is kept even when nothing changed, so the TTL holds. A failed write keeps no
		// stamp: a stamped value missing from models.json would read as a hand edit forever.
		if (result.errors.length === 0) saveState({ providers: state.providers, sources: state.sources });
		return { ...result, errors: [...errors, ...result.errors] };
	} finally {
		metaInFlight = false;
	}
}

// --------------------------------------------------------- pass: effort

let effortInFlight = false;

const EFFORT_KEYS = THINKING_LEVELS.filter((l) => l !== "off");
const sameMap = (a: Record<string, string | null> | undefined, b: Record<string, string | null> | undefined): boolean =>
	EFFORT_KEYS.every((l) => a?.[l] === b?.[l]);

const mapOf = (m: RtModel): Record<string, string | null> | undefined => (isObj(m.thinkingLevelMap) ? (m.thinkingLevelMap as Record<string, string | null>) : undefined);

function findEffort(efforts: HealState["efforts"], provider: string, id: string): HealState["efforts"][string] | undefined {
	const exact = efforts[modelKey(provider, id)];
	if (exact) return exact;
	const wanted = `${lower(provider)}\0${lower(id)}`;
	for (const [k, v] of Object.entries(efforts)) if (k.toLowerCase() === wanted) return v;
	return undefined;
}

/** Probe the reasoning efforts each relay accepts and remap rejected levels. A map the user
 *  shaped (a remap or a null) is theirs and never probed, not even when forced. */
export async function healEffort(deps: HealDeps, force: boolean, only?: RtModel[]): Promise<HealResult> {
	if (effortInFlight) return none();
	effortInFlight = true;
	try {
		const cfg = readForPass();
		if (!cfg) return none();
		const channels = new Map(
			channelsOf(cfg, deps)
				.filter((c) => c.api === "openai-completions" || c.api === "openai-responses")
				.map((c) => [lower(c.provider), c] as const),
		);
		if (channels.size === 0) return none();

		const state = loadState();
		const now = Date.now();
		const pending = (only ?? deps.models()).filter((m) => {
			const channel = m?.provider ? channels.get(lower(m.provider)) : undefined;
			if (!channel || !isEffortProbeable(m, channel.compat)) return false;
			const prev = findEffort(state.efforts, m.provider, m.id);
			// A shaped map (a null or a remap) is the user's unless the probe wrote it. A map an
			// older probe wrote with nearest-effort remaps is redone once, not on a timer.
			const probeWrote = prev !== undefined && sameMap(mapOf(m), prev.map);
			if (carriesRemap(mapOf(m)) && !probeWrote) return false;
			if (force || !prev) return true;
			if (probeWrote && !prev.failed && prev.exact !== true && carriesRemap(prev.map)) return true;
			if (prev.failed) return now - prev.at >= EFFORT_FAILURE_TTL_MS;
			return !sameMap(mapOf(m), prev.map);
		});
		if (pending.length === 0) return none();

		const errors: string[] = [];
		const answered: { model: RtModel; supported: string[] }[] = [];
		const deadline = now + EFFORT_BUDGET_MS;
		for (const model of pending) {
			deps.signal?.throwIfAborted();
			if (Date.now() >= deadline) {
				errors.push(`${model.provider}: probe budget exhausted`);
				break;
			}
			const channel = channels.get(lower(model.provider))!;
			let supported: string[];
			try {
				supported = await probeEffort(
					{ ...model, compat: { ...channel.compat, ...(model.compat ?? {}) } },
					{ baseUrl: channel.baseUrl, key: await channel.key(deps.signal), headers: channel.headers, fetchImpl: deps.fetchImpl, signal: deps.signal, deadline },
				);
			} catch (error) {
				deps.signal?.throwIfAborted();
				if (!(error instanceof Error) || error.name !== "TimeoutError" || Date.now() < deadline) throw error;
				errors.push(`${model.provider}: probe budget exhausted`);
				break;
			}
			deps.signal?.throwIfAborted();
			if (supported.length === 0) {
				// Stamped as failed so the next run waits the short TTL instead of re-sending.
				errors.push(`${model.provider}/${model.id}: no level answered (not patched)`);
				state.efforts[modelKey(model.provider, model.id)] = { at: now, map: mapOf(model) ?? {}, failed: true };
				continue;
			}
			answered.push({ model, supported });
		}

		const result = edit((fresh) => {
			const detail: string[] = [];
			for (const { model, supported } of answered) {
				const current = mapOf(model);
				const exact = buildEffortMap(supported)!;
				const next = sameMap(current, exact) ? undefined : exact;
				state.efforts[modelKey(model.provider, model.id)] = { at: Date.now(), map: exact, exact: true };
				if (!next) continue;
				const { slot, label } = modelSlot(providerEntry(fresh, model.provider), model.id, deps.ownsModels(model.provider));
				slot.thinkingLevelMap = next;
				const parts = Object.entries(next).flatMap(([level, value]) => (value === null ? [`${level}=unsupported`] : value === level ? [] : [`${level}->${value}`]));
				detail.push(`${model.provider} ${label}: thinkingLevelMap ${parts.join(", ")}`);
			}
			return detail;
		});
		saveState({ efforts: state.efforts });
		return { ...result, errors: [...errors, ...result.errors] };
	} finally {
		effortInFlight = false;
	}
}

const THINKING_FIELD_FORMATS = new Set(["deepseek", "zai", "ant-ling", "string-thinking"]);

/** A turn the endpoint rejected because of an unsupported request field: persist the
 *  per-model opt-out in modelOverrides so external catalog syncs rewriting models[] keep it.
 *  Offline and idempotent — safe for both Flags and Full modes. */
export function healRejectedField(model: RtModel, field: RejectedCompatField): HealResult {
	const api = lower(model.api);
	const compat = model.compat ?? {};
	if (field === "prompt_cache_key") {
		if (!isOpenAICompatible(api) || compat.promptCacheKeyMode === "disabled") return none();
		return edit((fresh) => {
			const { slot, label } = modelSlot(providerEntry(fresh, model.provider), model.id, true);
			const written = assignCompat(slot, { promptCacheKeyMode: "disabled" });
			return written.length ? [`${model.provider} ${label}: compat += promptCacheKeyMode=disabled (rejected by endpoint)`] : [];
		});
	}

	if (api !== "openai-completions") return none();
	const currentFormat = typeof compat.thinkingFormat === "string" ? compat.thinkingFormat : undefined;
	if (currentFormat !== undefined && !THINKING_FIELD_FORMATS.has(currentFormat)) return none();
	return edit((fresh) => {
		const { slot, label } = modelSlot(providerEntry(fresh, model.provider), model.id, true);
		const storedCompat = isObj(slot.compat) ? slot.compat : {};
		const patch: Compat = { thinkingFormat: "openai" };
		// DeepSeek's reasoning_content replay flag belongs to DeepSeek's thinking protocol;
		// clear it when falling back to standard OpenAI format.
		if (compat.requiresReasoningContentOnAssistantMessages === true || storedCompat.requiresReasoningContentOnAssistantMessages === true) {
			patch.requiresReasoningContentOnAssistantMessages = false;
		}
		const written = assignCompat(slot, patch);
		return written.length ? [`${model.provider} ${label}: compat += ${written.join(", ")} (thinking field rejected)`] : [];
	});
}

/** A turn the relay rejected for its effort: that one level becomes null in the model's map,
 *  so pi stops offering it and the other levels stay. The map is stamped as probe-written, so
 *  the shaped-map guard does not lock it as the user's and a later rejection can drop more. */
export function markRejectedLevel(deps: HealDeps, model: RtModel, level: string): HealResult {
	if (level === "off" || !(THINKING_LEVELS as readonly string[]).includes(level)) return none();
	const state = loadState();
	const result = edit((fresh) => {
		const { slot, label } = modelSlot(providerEntry(fresh, model.provider), model.id, deps.ownsModels(model.provider));
		const stored = isObj(slot.thinkingLevelMap) ? (slot.thinkingLevelMap as Record<string, string | null>) : mapOf(model);
		const base: Record<string, string | null> = { ...(stored ?? DEFAULT_THINKING_MAP) };
		if (base[level] === null) return [];
		const next = { ...base, [level]: null };
		slot.thinkingLevelMap = next;
		state.efforts[modelKey(model.provider, model.id)] = { at: Date.now(), map: next, exact: true };
		return [model.provider + " " + label + ": thinkingLevelMap " + level + "=unsupported (rejected by the relay)"];
	});
	if (result.changed) saveState({ efforts: state.efforts });
	return result;
}

// ----------------------------------------------------------- self-check

export const __test = {
	isObj,
	none,
	edit,
};
