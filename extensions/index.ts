/**
 * Single Pi extension entry point for @bismawy/pi-arnative.
 *
 * Pi's loader evaluates each file listed in `pi.extensions` with an isolated
 * jiti instance (`moduleCache: false`). Composing all features from one entry
 * point keeps a single module graph per load/reload instead of recompiling
 * shared `lib/` modules up to 14 times.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerLifecycleFeatures } from "../lib/runtime.ts";
import registerArnative from "../lib/features/arnative.ts";
import registerAskUser from "../lib/features/ask-user.ts";
import registerAutoCompact from "../lib/features/auto-compact.ts";
import registerBudget from "../lib/features/budget.ts";
import registerFooter from "../lib/features/footer.ts";
import registerModelHeal from "../lib/features/model-heal.ts";
import registerPlan from "../lib/features/plan.ts";
import registerRenderCache from "../lib/features/render-cache.ts";
import registerSectionHeaders from "../lib/features/headers.ts";
import registerTimestamps from "../lib/features/timestamps.ts";
import registerTodos from "../lib/features/todos.ts";
import registerTools from "../lib/features/tools.ts";
import registerUiRenderTweaks from "../lib/features/ui-render-tweaks.ts";
import registerUsage from "../lib/features/usage.ts";

const FEATURES: readonly ((pi: ExtensionAPI) => void)[] = [
	registerTools,
	registerSectionHeaders,
	registerFooter,
	registerTimestamps,
	registerUiRenderTweaks,
	registerRenderCache,
	registerUsage,
	registerBudget,
	registerAutoCompact,
	registerModelHeal,
	registerTodos,
	registerAskUser,
	registerPlan,
	registerArnative,
];

export default function registerPiArnative(pi: ExtensionAPI): void {
	registerLifecycleFeatures(pi, FEATURES);
}
