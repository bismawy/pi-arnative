/**
 * Transcript render cache — keep 200k–1M token sessions responsive in pi's TUI.
 *
 * Why: `pi-tui`'s `renderLayoutFrame` allocates a fresh frame cache on every redraw,
 * so `chatContainer.render(width)` re-renders every message and tool box from the start
 * of the session on every streaming delta, spinner tick, or editor keystroke.
 *
 * How:
 * - Known, settled transcript children inside `chatContainer` cache their `render(width)` output
 *   and reuse it until `width` changes, `rows` changes (for expanded tool boxes), the
 *   session/model resets, or the component mutates (`invalidate`, `updateContent`,
 *   `updateDisplay`, `setExpanded`, `handleMouse`, etc.).
 * - Active components (`isStreaming`, `isPartial`, `argsPending`, `status === "running"`,
 *   active thinking dot animation, or active hold-scroll) always render fresh, while all
 *   earlier settled history hits the per-child cache in O(1).
 * - Known Pi transcript components use tracked mutation methods. Custom and unknown
 *   components always render fresh because their nested mutations may not notify Pi.
 * - When every child is known and settled, the container checks child state, then
 *   reuses its cached `lines` and `mouseLayout` without rebuilding the combined array.
 * - Attaches at the `InteractiveMode.chatContainer` instance layer (not `Container.prototype`),
 *   so it never collides with `headers.ts` or `ui-render-tweaks.ts` prototype
 *   patches and sits outside `tools.ts` / `timestamps.ts` render wrappers.
 */
import {
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	InteractiveMode,
	ToolExecutionComponent,
	UserMessageComponent,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { patchOnce } from "../patch.ts";
import { RENDER_CACHE_KEY, choiceSetting } from "../preset-store.ts";
import { getRuntime } from "../runtime.ts";
import {
	activeToolLayout,
	isProgressBox,
	onToolLayoutChange,
	projectTranscriptChildren,
	registerProgressGroupLifecycle,
} from "./progress-group.ts";

/** Stored exactly as the picker shows them; `"On"` is the default. */
export const RENDER_CACHE_CHOICES = ["On", "Off"] as const;
export type RenderCacheChoice = (typeof RENDER_CACHE_CHOICES)[number];
const DEFAULT_RENDER_CACHE: RenderCacheChoice = "On";

const RENDER_CACHE_CONFIG_KEY = Symbol.for("pi-arnative.renderCache");
const INSTANCE_WRAP_KEY = Symbol.for("pi-arnative.renderCacheWrapped");
const INSTANCE_ORIG_KEY = Symbol.for("pi-arnative.renderCacheOriginals");

interface ChildMeta {
	version: number;
	interactionVersion: number;
	scrollOffset: number;
	expanded: boolean;
}

interface ChildCacheEntry {
	width: number;
	rows: number;
	epoch: number;
	version: number;
	interactionVersion: number;
	scrollOffset: number;
	expanded: boolean;
	lines: string[];
}

interface ContainerCacheEntry {
	width: number;
	rows: number;
	epoch: number;
	version: number;
	hasExpanded: boolean;
	children: unknown[];
	childMeta: ChildMeta[];
	parts: Array<readonly string[]>;
	lines: string[];
	mouseChildren: Array<{ component: unknown; height: number }>;
	childLines: ContainerChildLines;
}

/**
 * Settled-prefix + last-frame cache used while trailing children are dynamic (streaming
 * assistant or active progress box). Reuses the settled transcript prefix via native
 * `.slice()`, and returns `lines` directly with zero allocations when dynamic children
 * return the same cached array reference (e.g. between 500ms progress spinner frames).
 */
interface DynamicFrameEntry {
	width: number;
	rows: number;
	epoch: number;
	prefixLen: number;
	prefixHasExpanded: boolean;
	prefixChildren: unknown[];
	prefixMeta: ChildMeta[];
	prefixParts: Array<readonly string[]>;
	prefixLines: string[];
	prefixMouseChildren: Array<{ component: unknown; height: number }>;
	allKnownTail: boolean;
	children: unknown[];
	parts: Array<readonly string[]>;
	lines: string[];
	mouseChildren: Array<{ component: unknown; height: number }>;
	childLines: ContainerChildLines;
}

const MAX_WIDTH_ENTRIES = 3;

// Exact prototypes exclude extension subclasses with unknown render/invalidation behavior.
const CACHEABLE_CHILD_PROTOTYPES = new Set<object>([
	AssistantMessageComponent.prototype,
	BashExecutionComponent.prototype,
	BranchSummaryMessageComponent.prototype,
	CompactionSummaryMessageComponent.prototype,
	ToolExecutionComponent.prototype,
	UserMessageComponent.prototype,
	Text.prototype,
]);

function isCacheableChild(child: unknown): boolean {
	if (!child || typeof child !== "object") return false;
	if (isProgressBox(child)) return true;
	return CACHEABLE_CHILD_PROTOTYPES.has(Object.getPrototypeOf(child));
}

interface RenderCacheState {
	epoch: number;
	versions: WeakMap<object, number>;
	childCache: WeakMap<object, ChildCacheEntry[]>;
	containerCache: WeakMap<object, ContainerCacheEntry[]>;
	dynamicFrameCache: WeakMap<object, DynamicFrameEntry>;
	/** Incremented on every cache hit/miss when needed by diagnostics/self-checks. */
	stats: { containerHits: number; childHits: number; childRenders: number };
}

function getCacheState(): RenderCacheState {
	const rt = getRuntime();
	if (!rt.renderCacheState) {
		rt.renderCacheState = {
			epoch: 0,
			versions: new WeakMap(),
			childCache: new WeakMap(),
			containerCache: new WeakMap(),
			dynamicFrameCache: new WeakMap(),
			stats: { containerHits: 0, childHits: 0, childRenders: 0 },
		} satisfies RenderCacheState;
	}
	const s = rt.renderCacheState as RenderCacheState;
	if (!s.dynamicFrameCache) s.dynamicFrameCache = new WeakMap();
	return s;
}

const renderCacheSetting = choiceSetting(RENDER_CACHE_KEY, RENDER_CACHE_CHOICES, DEFAULT_RENDER_CACHE);

/** Current Render cache mode (`"On"` by default). */
export const activeRenderCache = (): RenderCacheChoice => renderCacheSetting.get();

/** Update the Render cache choice and drop stale cached frames. */
export function setRenderCache(choice: RenderCacheChoice): void {
	renderCacheSetting.set(choice);
	clearRenderCache();
}

/** Drop all cached lines (e.g. on `/reload`, session switch, or model switch). */
export function clearRenderCache(): void {
	const state = getCacheState();
	state.epoch += 1;
	state.childCache = new WeakMap();
	state.containerCache = new WeakMap();
	state.dynamicFrameCache = new WeakMap();
}

function findWidthEntry<T extends { width: number }>(
	list: T[] | undefined,
	width: number,
	valid: (entry: T) => boolean,
): T | undefined {
	if (!list) return undefined;
	for (let i = list.length - 1; i >= 0; i--) {
		const entry = list[i]!;
		if (entry.width !== width || !valid(entry)) continue;
		if (i !== list.length - 1) {
			list.splice(i, 1);
			list.push(entry);
		}
		return entry;
	}
	return undefined;
}

function putWidthEntry<T extends { width: number }>(
	map: WeakMap<object, T[]>,
	key: object,
	entry: T,
	keepValid: (item: T) => boolean,
): void {
	const prev = map.get(key);
	const next = prev ? prev.filter((item) => item.width !== entry.width && keepValid(item)) : [];
	next.push(entry);
	if (next.length > MAX_WIDTH_ENTRIES) next.shift();
	map.set(key, next);
}

function bumpVersion(comp: unknown): void {
	if (!comp || typeof comp !== "object") return;
	const state = getCacheState();
	state.versions.set(comp, (state.versions.get(comp) ?? 0) + 1);
}

function terminalRows(): number {
	return process.stdout?.rows || 28;
}

/** True when a transcript component is currently animating, streaming, or hold-scrolling. */
export function isDynamicChild(child: unknown): boolean {
	if (!child || typeof child !== "object") return false;
	if (isProgressBox(child)) return child.isDynamic();
	const c = child as Record<string | symbol, unknown>;
	if (c.isStreaming === true) return true;
	if (c.isPartial === true || c.argsPending === true) return true;
	if (c.status === "running") return true;
	const thinking = getRuntime().thinkingLabelState;
	if (thinking?.active?.has(child)) return true;
	return false;
}

type AnyFn = (...args: any[]) => any;
type MarkedWrap = AnyFn & { [INSTANCE_WRAP_KEY]?: true };

/**
 * Wrap an instance method without touching the prototype chain, so prototype-level
 * patches from sibling extensions (`tools.ts`, `timestamps.ts`, `headers.ts`,
 * `ui-render-tweaks.ts`) continue to run and reinstall cleanly across `/reload`.
 */
function wrapInstanceMethod(
	obj: Record<string | symbol, any>,
	key: string,
	build: (callNext: (self: any, args: unknown[]) => unknown) => AnyFn,
): void {
	let originals = Object.hasOwn(obj, INSTANCE_ORIG_KEY)
		? (obj[INSTANCE_ORIG_KEY] as Record<string, AnyFn>)
		: undefined;
	if (!originals) {
		originals = {};
		Object.defineProperty(obj, INSTANCE_ORIG_KEY, { value: originals, configurable: true });
	}
	const desc = Object.getOwnPropertyDescriptor(obj, key);
	if (desc && typeof desc.value === "function" && !(desc.value as MarkedWrap)[INSTANCE_WRAP_KEY] && !Object.hasOwn(originals, key)) {
		originals[key] = desc.value as AnyFn;
	}
	const callNext = (self: any, args: unknown[]): unknown => {
		const own = Object.hasOwn(originals!, key) ? originals![key] : undefined;
		const fn = own ?? Object.getPrototypeOf(self)?.[key];
		return typeof fn === "function" ? fn.apply(self, args) : undefined;
	};
	const wrapped = build(callNext) as MarkedWrap;
	wrapped[INSTANCE_WRAP_KEY] = true;
	obj[key] = wrapped;
}

const CHILD_MUTATORS = [
	"invalidate",
	"addChild",
	"removeChild",
	"clear",
	"updateContent",
	"updateDisplay",
	"updateArgs",
	"updateResult",
	"markExecutionStarted",
	"setArgsComplete",
	"setExpanded",
	"setShowImages",
	"setImageWidthCells",
	"setOutputPad",
	"setHideThinkingBlock",
	"setHiddenThinkingLabel",
	"setText",
	"setCustomBgFn",
	"rebuild",
	"appendOutput",
	"setComplete",
] as const;

// Per-module-load tracking so `/reload` reinstalls fresh wrappers once per object.
const hookedContainers = new WeakSet<object>();
const hookedChildren = new WeakSet<object>();

function attachChildHooks(child: unknown): void {
	if (!child || typeof child !== "object" || !isCacheableChild(child) || hookedChildren.has(child)) return;
	hookedChildren.add(child);
	const obj = child as Record<string | symbol, any>;
	for (const method of CHILD_MUTATORS) {
		if (typeof obj[method] !== "function") continue;
		wrapInstanceMethod(obj, method, (callNext) => function (this: any, ...args: unknown[]) {
			bumpVersion(this);
			return callNext(this, args);
		});
	}
	for (const inputMethod of ["handleMouse", "handleInput"] as const) {
		if (typeof obj[inputMethod] !== "function") continue;
		wrapInstanceMethod(obj, inputMethod, (callNext) => function (this: any, ...args: unknown[]) {
			const res = callNext(this, args);
			if (inputMethod === "handleInput" || res !== undefined) bumpVersion(this);
			return res;
		});
	}
}

export interface ContainerChildLines {
	readonly width: number;
	readonly children: readonly unknown[];
	/** Pi 1.6.0-1.10.x flat child line parts. */
	readonly parts?: Array<readonly string[]>;
	/** Pi 1.6.0-1.10.x joined lines. */
	readonly lines?: readonly string[];
	/** Pi >= 1.11.0 structured child entries (`ChildLines`). */
	readonly entries?: Array<{ kind: "lines"; lines: readonly string[] } | { kind: "nested"; childLines: ContainerChildLines }>;
	/** Pi >= 1.11.0 total line count (`ChildLines`). */
	readonly height?: number;
	joinLines?(): readonly string[];
	anchorAt?(row: number): unknown;
	rowOf?(anchor: unknown): number | undefined;
}

type ChildLinesCtor = new (
	width: number,
	children: readonly unknown[],
	entries: Array<{ kind: "lines"; lines: readonly string[] }>,
) => ContainerChildLines;

// Per-Container-prototype lookup for Pi >= 1.11.0's internal `ChildLines` class (not exported
// from `@earendil-works/pi-tui`, so we obtain it once via `Container.prototype[Symbol("renderChildLines")]`).
const childLinesCtorByProto = new WeakMap<object, ChildLinesCtor | null>();

function resolveChildLinesCtor(container: ChatContainerLike): ChildLinesCtor | null {
	const proto = Object.getPrototypeOf(container) as object | null;
	if (!proto || proto === Object.prototype) return null;
	if (childLinesCtorByProto.has(proto)) return childLinesCtorByProto.get(proto) ?? null;

	const existing = container.childLines as { entries?: unknown; constructor?: unknown } | undefined;
	if (
		existing &&
		Array.isArray(existing.entries) &&
		typeof existing.constructor === "function" &&
		existing.constructor !== Object
	) {
		const ctor = existing.constructor as ChildLinesCtor;
		childLinesCtorByProto.set(proto, ctor);
		return ctor;
	}

	let cur: object | null = proto;
	while (cur && cur !== Object.prototype) {
		for (const sym of Object.getOwnPropertySymbols(cur)) {
			if (sym.description !== "renderChildLines") continue;
			const desc = Object.getOwnPropertyDescriptor(cur, sym);
			if (typeof desc?.value !== "function") continue;
			const sample = (desc.value as (width: number) => unknown).call(
				{ children: [], childLines: undefined },
				0,
			) as { entries?: unknown; constructor?: unknown } | undefined;
			if (
				sample &&
				Array.isArray(sample.entries) &&
				typeof sample.constructor === "function" &&
				sample.constructor !== Object
			) {
				const ctor = sample.constructor as ChildLinesCtor;
				childLinesCtorByProto.set(proto, ctor);
				return ctor;
			}
		}
		cur = Object.getPrototypeOf(cur) as object | null;
	}

	childLinesCtorByProto.set(proto, null);
	return null;
}

function buildChildLines(
	container: ChatContainerLike,
	width: number,
	children: unknown[],
	parts: Array<readonly string[]>,
	lines: readonly string[],
): ContainerChildLines {
	const Ctor = resolveChildLinesCtor(container);
	if (Ctor) {
		const entries: Array<{ kind: "lines"; lines: readonly string[] }> = new Array(parts.length);
		for (let i = 0; i < parts.length; i++) {
			entries[i] = { kind: "lines", lines: parts[i]! };
		}
		return new Ctor(width, children, entries);
	}
	return { width, children, parts, lines };
}

export interface ChatContainerLike {
	children: unknown[];
	/** Pi < 1.6.0 mouse layout cache. */
	mouseLayout?: { width: number; children: Array<{ component: unknown; height: number }> };
	/** Pi 1.6.0-1.10.x (`parts`/`lines`) or Pi >= 1.11.0 (`ChildLines` with `entries`/`height`) layout cache. */
	childLines?: ContainerChildLines;
	render(width: number): readonly string[];
	invalidate?: () => void;
	addChild?: (component: unknown) => void;
	removeChild?: (component: unknown) => void;
	clear?: () => void;
	handleMouse?: (event: unknown) => unknown;
}

/** 32-bit FNV-1a mix (odd multiplier = bijective mod 2^32, so early values never shift out). */
function mixHash(hash: number, value: number): number {
	return Math.imul(hash ^ (value | 0), 0x01000193) | 0;
}

function childMetaOf(child: unknown, state: RenderCacheState): ChildMeta {
	if (!child || typeof child !== "object") {
		return { version: 0, interactionVersion: 0, scrollOffset: 0, expanded: false };
	}
	if (isProgressBox(child)) {
		const items = child.getItems();
		let hash = mixHash(0x811c9dc5 | 0, items.length);
		let expanded = false;
		for (const item of items) {
			if (item && typeof item === "object") {
				attachChildHooks(item);
				const itemVer = state.versions.get(item) ?? 0;
				const itemExp = Boolean((item as { expanded?: boolean }).expanded);
				if (itemExp) expanded = true;
				hash = mixHash(hash, itemVer);
				hash = mixHash(hash, itemExp ? 1 : 0);
			}
		}
		return {
			version: hash,
			interactionVersion: child.getInteractionVersion(),
			scrollOffset: child.getScrollSignature(),
			expanded: expanded || items.length > 6,
		};
	}
	const cObj = child as Record<string | symbol, unknown>;
	return {
		version: state.versions.get(cObj) ?? 0,
		interactionVersion: 0,
		scrollOffset: 0,
		expanded: Boolean(cObj.expanded),
	};
}

function renderProjectedDirect(container: ChatContainerLike, children: readonly unknown[], width: number): string[] {
	const lines: string[] = [];
	const mouseChildren: Array<{ component: unknown; height: number }> = [];
	const snapshot: unknown[] = new Array(children.length);
	const parts: Array<readonly string[]> = new Array(children.length);
	for (let i = 0; i < children.length; i++) {
		const child = children[i] as { render?: (w: number) => readonly string[] } | null | undefined;
		snapshot[i] = child;
		const childLines = child && typeof child.render === "function" ? child.render(width) : [];
		parts[i] = childLines;
		mouseChildren.push({ component: child, height: childLines.length });
		for (let j = 0; j < childLines.length; j++) lines.push(childLines[j]!);
	}
	container.mouseLayout = { width, children: mouseChildren };
	container.childLines = buildChildLines(container, width, snapshot, parts, lines);
	return lines;
}

function renderCachedChatContainer(
	container: ChatContainerLike,
	width: number,
	callNextRender: (self: any, args: unknown[]) => unknown,
): string[] {
	const rawChildren = Array.isArray(container.children) ? container.children : [];
	const grouped = activeToolLayout() === "Grouped";
	const children = grouped ? projectTranscriptChildren(rawChildren) : rawChildren;

	if (activeRenderCache() !== "On") {
		if (!grouped) return callNextRender(container, [width]) as string[];
		return renderProjectedDirect(container, children, width);
	}

	const state = getCacheState();
	const rows = terminalRows();
	const containerVer = state.versions.get(container) ?? 0;

	const cached = findWidthEntry(
		state.containerCache.get(container),
		width,
		(entry) =>
			(!entry.hasExpanded || entry.rows === rows) &&
			entry.epoch === state.epoch &&
			entry.version === containerVer &&
			entry.children.length === children.length,
	);
	if (cached) {
		let allClean = true;
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (child !== cached.children[i] || !isCacheableChild(child) || isDynamicChild(child)) {
				allClean = false;
				break;
			}
			const cur = childMetaOf(child, state);
			const meta = cached.childMeta[i]!;
			if (
				meta.version !== cur.version ||
				meta.interactionVersion !== cur.interactionVersion ||
				meta.scrollOffset !== cur.scrollOffset ||
				meta.expanded !== cur.expanded
			) {
				allClean = false;
				break;
			}
		}
		if (allClean) {
			state.stats.containerHits += 1;
			container.mouseLayout = { width, children: cached.mouseChildren };
			container.childLines = cached.childLines;
			return cached.lines;
		}
	}

	// Settled-prefix fast path when trailing children are dynamic: avoid rebuilding and
	// re-pushing tens of thousands of settled lines on every spinner/streaming tick.
	const prevDyn = state.dynamicFrameCache.get(container);
	let reusedPrefix = 0;
	if (
		prevDyn &&
		prevDyn.width === width &&
		prevDyn.epoch === state.epoch &&
		(!prevDyn.prefixHasExpanded || prevDyn.rows === rows) &&
		prevDyn.prefixLen > 0 &&
		prevDyn.prefixLen <= children.length
	) {
		let prefixClean = true;
		for (let i = 0; i < prevDyn.prefixLen; i++) {
			const child = children[i];
			if (child !== prevDyn.prefixChildren[i] || !isCacheableChild(child) || isDynamicChild(child)) {
				prefixClean = false;
				break;
			}
			const cur = childMetaOf(child, state);
			const meta = prevDyn.prefixMeta[i]!;
			if (
				meta.version !== cur.version ||
				meta.interactionVersion !== cur.interactionVersion ||
				meta.scrollOffset !== cur.scrollOffset ||
				meta.expanded !== cur.expanded
			) {
				prefixClean = false;
				break;
			}
		}
		if (prefixClean) reusedPrefix = prevDyn.prefixLen;
	}

	const renderSingleChild = (
		child: ({ render?: (w: number) => readonly string[] } & Record<string | symbol, unknown>) | null | undefined,
	): {
		lines: readonly string[];
		meta: ChildMeta;
		cacheable: boolean;
		dynamic: boolean;
		expanded: boolean;
	} => {
		if (!child || typeof child.render !== "function") {
			return {
				lines: [],
				meta: { version: 0, interactionVersion: 0, scrollOffset: 0, expanded: false },
				cacheable: true,
				dynamic: false,
				expanded: false,
			};
		}
		if (!isProgressBox(child)) attachChildHooks(child);
		const isObj = typeof child === "object";
		const curMeta = childMetaOf(child, state);
		const { version: ver, interactionVersion, scrollOffset, expanded } = curMeta;
		const cacheable = isCacheableChild(child);
		const dynamic = isDynamicChild(child);
		if (!cacheable || dynamic) {
			state.stats.childRenders += 1;
			return { lines: child.render(width), meta: curMeta, cacheable, dynamic, expanded };
		}
		const hit = isObj
			? findWidthEntry(
					state.childCache.get(child),
					width,
					(entry) =>
						entry.epoch === state.epoch &&
						entry.version === ver &&
						entry.interactionVersion === interactionVersion &&
						entry.scrollOffset === scrollOffset &&
						entry.expanded === expanded &&
						(!expanded || entry.rows === rows),
				)
			: undefined;
		if (hit) {
			state.stats.childHits += 1;
			return { lines: hit.lines, meta: curMeta, cacheable: true, dynamic: false, expanded };
		}
		state.stats.childRenders += 1;
		const childLines = child.render(width);
		if (isObj) {
			putWidthEntry(
				state.childCache,
				child,
				{
					width,
					rows,
					epoch: state.epoch,
					version: ver,
					interactionVersion,
					scrollOffset,
					expanded,
					lines: [...childLines],
				},
				(entry) =>
					entry.epoch === state.epoch &&
					entry.version === ver &&
					entry.interactionVersion === interactionVersion &&
					entry.scrollOffset === scrollOffset &&
					entry.expanded === expanded,
			);
		}
		return { lines: childLines, meta: curMeta, cacheable: true, dynamic: false, expanded };
	};

	if (reusedPrefix > 0 && prevDyn) {
		const tailLen = children.length - reusedPrefix;
		const tailLinesList: Array<readonly string[]> = new Array(tailLen);
		const tailMetas: ChildMeta[] = new Array(tailLen);
		const tailCacheable: boolean[] = new Array(tailLen);
		const tailDynamic: boolean[] = new Array(tailLen);
		let allTailSettled = true;
		let allKnownTail = true;
		let tailMatchesPrev = prevDyn.allKnownTail && children.length === prevDyn.children.length;
		let hasExpanded = prevDyn.prefixHasExpanded;

		for (let t = 0; t < tailLen; t++) {
			const i = reusedPrefix + t;
			const child = children[i] as { render?: (w: number) => readonly string[] } & Record<string | symbol, unknown>;
			const res = renderSingleChild(child);
			tailLinesList[t] = res.lines;
			tailMetas[t] = res.meta;
			tailCacheable[t] = res.cacheable;
			tailDynamic[t] = res.dynamic;
			if (res.expanded) hasExpanded = true;
			if (!res.cacheable) allKnownTail = false;
			if (!res.cacheable || res.dynamic) allTailSettled = false;
			if (tailMatchesPrev && (!res.cacheable || child !== prevDyn.children[i] || res.lines !== prevDyn.parts[i])) {
				tailMatchesPrev = false;
			}
		}

		// Zero-allocation frame hit: settled prefix unchanged and every dynamic tail child
		// returned the exact same cached array reference.
		if (tailMatchesPrev && !allTailSettled) {
			state.stats.containerHits += 1;
			container.mouseLayout = { width, children: prevDyn.mouseChildren };
			container.childLines = prevDyn.childLines;
			return prevDyn.lines;
		}

		const lines = prevDyn.prefixLines.slice();
		const mouseChildren = prevDyn.prefixMouseChildren.slice();
		const snapshot = prevDyn.prefixChildren.slice();
		const parts = prevDyn.prefixParts.slice();
		const childMeta = prevDyn.prefixMeta.slice();
		let newPrefixLen = reusedPrefix;
		let newPrefixHasExpanded = prevDyn.prefixHasExpanded;
		let newPrefixLineCount = prevDyn.prefixLines.length;
		let stillPrefix = true;

		for (let t = 0; t < tailLen; t++) {
			const i = reusedPrefix + t;
			const child = children[i];
			const childLines = tailLinesList[t]!;
			snapshot.push(child);
			parts.push(childLines);
			childMeta.push(tailMetas[t]!);
			mouseChildren.push({ component: child, height: childLines.length });
			for (let j = 0; j < childLines.length; j++) lines.push(childLines[j]!);
			if (stillPrefix && tailCacheable[t] && !tailDynamic[t]) {
				newPrefixLen += 1;
				if (tailMetas[t]!.expanded) newPrefixHasExpanded = true;
				newPrefixLineCount += childLines.length;
			} else {
				stillPrefix = false;
			}
		}

		const childLines = buildChildLines(container, width, snapshot, parts, lines);
		container.mouseLayout = { width, children: mouseChildren };
		container.childLines = childLines;
		if (allTailSettled) {
			state.dynamicFrameCache.delete(container);
			putWidthEntry(
				state.containerCache,
				container,
				{
					width,
					rows,
					epoch: state.epoch,
					version: containerVer,
					hasExpanded,
					children: snapshot,
					childMeta,
					parts,
					lines,
					mouseChildren,
					childLines,
				},
				(entry) => entry.epoch === state.epoch && entry.version === containerVer,
			);
		} else {
			state.containerCache.delete(container);
			const prefixChanged = newPrefixLen !== reusedPrefix;
			state.dynamicFrameCache.set(container, {
				width,
				rows,
				epoch: state.epoch,
				prefixLen: newPrefixLen,
				prefixHasExpanded: newPrefixHasExpanded,
				prefixChildren: prefixChanged ? snapshot.slice(0, newPrefixLen) : prevDyn.prefixChildren,
				prefixMeta: prefixChanged ? childMeta.slice(0, newPrefixLen) : prevDyn.prefixMeta,
				prefixParts: prefixChanged ? parts.slice(0, newPrefixLen) : prevDyn.prefixParts,
				prefixLines: prefixChanged ? lines.slice(0, newPrefixLineCount) : prevDyn.prefixLines,
				prefixMouseChildren: prefixChanged ? mouseChildren.slice(0, newPrefixLen) : prevDyn.prefixMouseChildren,
				allKnownTail,
				children: snapshot,
				parts,
				lines,
				mouseChildren,
				childLines,
			});
		}
		return lines;
	}

	const lines: string[] = [];
	const mouseChildren: Array<{ component: unknown; height: number }> = [];
	const snapshot: unknown[] = new Array(children.length);
	const parts: Array<readonly string[]> = new Array(children.length);
	const childMeta: ChildMeta[] = new Array(children.length);
	let allChildrenCacheable = true;
	let allKnownTail = true;
	let hasExpanded = false;
	let prefixLen = 0;
	let prefixHasExpanded = false;
	let prefixLineCount = 0;
	let stillPrefix = true;

	for (let i = 0; i < children.length; i++) {
		const child = children[i] as { render?: (w: number) => readonly string[] } & Record<string | symbol, unknown>;
		snapshot[i] = child;
		const res = renderSingleChild(child);
		childMeta[i] = res.meta;
		if (res.expanded) hasExpanded = true;
		if (!res.cacheable || res.dynamic) {
			allChildrenCacheable = false;
			stillPrefix = false;
			if (!res.cacheable) allKnownTail = false;
		} else if (stillPrefix) {
			prefixLen += 1;
			if (res.expanded) prefixHasExpanded = true;
			prefixLineCount += res.lines.length;
		}
		parts[i] = res.lines;
		mouseChildren.push({ component: child, height: res.lines.length });
		for (let j = 0; j < res.lines.length; j++) {
			lines.push(res.lines[j]!);
		}
	}

	const childLines = buildChildLines(container, width, snapshot, parts, lines);
	container.mouseLayout = { width, children: mouseChildren };
	container.childLines = childLines;
	if (allChildrenCacheable) {
		state.dynamicFrameCache.delete(container);
		putWidthEntry(
			state.containerCache,
			container,
			{
				width,
				rows,
				epoch: state.epoch,
				version: containerVer,
				hasExpanded,
				children: snapshot,
				childMeta,
				parts,
				lines,
				mouseChildren,
				childLines,
			},
			(entry) => entry.epoch === state.epoch && entry.version === containerVer,
		);
	} else {
		state.containerCache.delete(container);
		if (prefixLen > 0) {
			state.dynamicFrameCache.set(container, {
				width,
				rows,
				epoch: state.epoch,
				prefixLen,
				prefixHasExpanded,
				prefixChildren: snapshot.slice(0, prefixLen),
				prefixMeta: childMeta.slice(0, prefixLen),
				prefixParts: parts.slice(0, prefixLen),
				prefixLines: lines.slice(0, prefixLineCount),
				prefixMouseChildren: mouseChildren.slice(0, prefixLen),
				allKnownTail,
				children: snapshot,
				parts,
				lines,
				mouseChildren,
				childLines,
			});
		} else {
			state.dynamicFrameCache.delete(container);
		}
	}
	return lines;
}

/** Attach render caching to a `chatContainer` instance (idempotent per module load, reload-safe). */
export function attachChatContainer(container: unknown): void {
	if (!container || typeof container !== "object" || hookedContainers.has(container)) return;
	hookedContainers.add(container);
	const obj = container as Record<string | symbol, any>;

	if (typeof obj.render === "function") {
		wrapInstanceMethod(obj, "render", (callNext) => function (this: ChatContainerLike, width: number): string[] {
			return renderCachedChatContainer(this, width, callNext);
		});
	}
	for (const method of ["addChild", "removeChild", "clear"] as const) {
		if (typeof obj[method] !== "function") continue;
		wrapInstanceMethod(obj, method, (callNext) => function (this: any, ...args: unknown[]) {
			bumpVersion(this);
			if (method === "addChild") attachChildHooks(args[0]);
			return callNext(this, args);
		});
	}
	if (typeof obj.invalidate === "function") {
		wrapInstanceMethod(obj, "invalidate", (callNext) => function (this: any, ...args: unknown[]) {
			bumpVersion(this);
			if (Array.isArray(this.children)) {
				for (const child of this.children) bumpVersion(child);
			}
			return callNext(this, args);
		});
	}
	if (typeof obj.handleMouse === "function") {
		wrapInstanceMethod(obj, "handleMouse", (callNext) => function (this: any, ...args: unknown[]) {
			const ev = args[0] as { width?: number } | undefined;
			if (ev && typeof ev.width === "number" && typeof this.render === "function") {
				const needsEntries = resolveChildLinesCtor(this) !== null;
				if (this.childLines?.width !== ev.width || (needsEntries && !Array.isArray(this.childLines?.entries))) {
					this.render(ev.width);
				}
			}
			const res = callNext(this, args);
			if (res !== undefined) bumpVersion(this);
			return res;
		});
	}
}

onToolLayoutChange(clearRenderCache);

// Install InteractiveMode hooks so `this.chatContainer` is attached on startup,
// `/reload`, session switch, and any incoming chat/tool event.
if (InteractiveMode?.prototype) {
	const modeProto = InteractiveMode.prototype as unknown as Record<string, unknown>;
	const hookPoints = [
		"init",
		"handleReloadCommand",
		"renderSessionContext",
		"renderSessionEntries",
		"renderSessionItems",
		"renderCurrentSessionState",
		"rebuildChatFromMessages",
		"addMessageToChat",
		"handleEvent",
		"updateThinkingBlockVisibility",
	] as const;
	for (const method of hookPoints) {
		if (typeof modeProto[method] !== "function") continue;
		patchOnce(modeProto, method, (orig) => function (this: { chatContainer?: unknown }, ...args: unknown[]) {
			attachChatContainer(this.chatContainer);
			return orig.apply(this, args);
		});
	}
}

export default function registerRenderCache(pi: ExtensionAPI): void {
	registerProgressGroupLifecycle(pi);
	pi.on("session_start", async () => {
		clearRenderCache();
	});
	pi.on("model_select", async () => {
		clearRenderCache();
	});
	pi.on("session_compact", async () => {
		clearRenderCache();
	});
}

export const __test = {
	RENDER_CACHE_CONFIG_KEY,
};
