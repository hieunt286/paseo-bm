/**
 * Tokens and cost of a rebuilt trace (WP-206.1.2, WP-209; Dashboard Design §9;
 * code review 2026-09-30 §4): its token sums per model, role and agent.
 *
 * Never prices anything itself: the price table is handed in (`price`), so
 * this module never has to know about money. Pure, like the rebuild it reads
 * (`traces.ts`).
 */
import { freshInputTokensOf } from "../shared/turn-tokens";
import type { TraceRecord, Usage } from "../shared/contracts";
import type { ReconstructedTrace } from "./traces";

/**
 * The model a turn actually ran on (delta 20260918 §4.2): the running model the
 * collector recorded in `runtime`, else the configured one in `usage`. Records
 * written before that delta only have the second. Every grouping by model uses
 * this one definition, so cost, the per-model lines and the overview agree.
 */
export function effectiveModel(record: Pick<TraceRecord, "runtime" | "usage">): string | null {
  return record.runtime?.model ?? record.usage?.model ?? null;
}

/**
 * Sums the tokens a trace used. Cost is left unpriced here (`unavailable`):
 * WP-209 owns the price table and applies it, so this module never has to know
 * about money.
 *
 * The sum's `inputTokens` is the input NOT read from cache
 * (`freshInputTokensOf`): a Codex turn reports its cached tokens inside its
 * input, and adding or pricing them again beside `cachedInputTokens` counted
 * them twice. So fresh input + cached + output is the true total everywhere a
 * summed usage is shown, and each part is priced at its own rate.
 */
export function summariseUsage(trace: ReconstructedTrace): Usage {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let model: string | null = null;
  for (const record of trace.records) {
    if (record.usage === null) continue;
    inputTokens += freshInputTokensOf(record);
    cachedInputTokens += record.usage.cachedInputTokens;
    outputTokens += record.usage.outputTokens;
    // The model the turn ran on, so a part priced below is priced as what ran.
    model = effectiveModel(record) ?? model;
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    costUsd: null,
    costBasis: "unavailable",
    model,
    pricesUpdatedAt: null,
  };
}

const tokensOf = (usage: Usage) => usage.inputTokens + usage.cachedInputTokens + usage.outputTokens;

/**
 * A trace's records grouped by the model they ran on (`effectiveModel`, delta
 * 20260918 §4.3), in order of first appearance, each summed and still unpriced.
 * Parts without tokens are dropped. `key` is the model without a provider
 * prefix — `bm-worker/claude-opus-5` and `claude-opus-5` are one model, and the
 * price table accepts both — or `""` when no model is known.
 */
function modelParts(trace: ReconstructedTrace): Array<{ key: string; usage: Usage }> {
  const byModel = new Map<string, TraceRecord[]>();
  for (const record of trace.records) {
    if (record.usage === null) continue;
    const model = effectiveModel(record) ?? "";
    const key = model.slice(model.lastIndexOf("/") + 1);
    byModel.set(key, [...(byModel.get(key) ?? []), record]);
  }
  return [...byModel.entries()]
    .map(([key, records]) => ({ key, usage: summariseUsage({ ...trace, records }) }))
    .filter((part) => tokensOf(part.usage) > 0);
}

/**
 * Tokens and cost of a trace per model it ran on (delta 20260918 §4.3,
 * REQ-058d): the same parts `usageOfTrace` prices, so the lines add up to its
 * total. A model without a price keeps `costUsd: null` and shows tokens only.
 */
export function usageByModelOf(
  trace: ReconstructedTrace,
  price?: (usage: Usage) => Usage,
): Array<{ model: string | null; usage: Usage }> {
  return modelParts(trace).map((part) => {
    const model = part.key === "" ? null : part.key;
    const usage = { ...part.usage, model };
    return { model, usage: price === undefined ? usage : price(usage) };
  });
}

/**
 * Tokens and cost per role and model (delta 20260918 §4.3, REQ-058e): the
 * per-model parts of each role's records, so a role's lines add up to what its
 * agents used and a model is keyed the same way as everywhere else.
 */
export function usageByModelRoleOf(
  trace: ReconstructedTrace,
  price?: (usage: Usage) => Usage,
): Array<{ role: TraceRecord["role"]; model: string | null; usage: Usage }> {
  const roles = [...new Set(trace.records.map((record) => record.role))];
  return roles.flatMap((role) =>
    usageByModelOf({ ...trace, records: trace.records.filter((record) => record.role === role) }, price).map((entry) => ({
      role,
      ...entry,
    })),
  );
}

/**
 * A trace's total usage, priced per model (delta 20260917 §5.4).
 *
 * The total used to price the summed tokens of every agent with one model —
 * the model of the last record — so on 2026-09-16 the Codex Reviewers' tokens
 * were charged as claude-opus-5 and the total ($17.71) did not match the
 * agents ($0.68 + $14.55). Now each model is priced on its own, the money is
 * the sum of the priced parts, and tokens from a model without a price are
 * named in a notice instead of being priced wrongly or hiding the rest.
 */
export function usageOfTrace(
  trace: ReconstructedTrace,
  price?: (usage: Usage) => Usage,
): { usage: Usage; notice: string | null } {
  const parts = modelParts(trace);
  const total = summariseUsage(trace);
  // No tokens at all: nothing to split, so keep the plain result.
  if (parts.length === 0) return { usage: price === undefined ? total : price(total), notice: null };
  const model = parts.length === 1 && parts[0]!.key !== "" ? parts[0]!.key : null;
  if (price === undefined) return { usage: { ...total, model }, notice: null };

  let costUsd: number | null = null;
  let pricesUpdatedAt: string | null = null;
  const unpricedModels: string[] = [];
  let unpricedTokens = 0;
  for (const part of parts) {
    const priced = price(part.usage);
    if (priced.costUsd === null) {
      unpricedModels.push(part.key === "" ? "unknown model" : part.key);
      unpricedTokens += tokensOf(part.usage);
      continue;
    }
    costUsd = (costUsd ?? 0) + priced.costUsd;
    pricesUpdatedAt = pricesUpdatedAt ?? priced.pricesUpdatedAt;
  }
  return {
    usage: {
      ...total,
      model,
      costUsd: costUsd === null ? null : Math.round(costUsd * 10_000) / 10_000,
      costBasis: costUsd === null ? "unavailable" : "estimated",
      pricesUpdatedAt,
    },
    notice:
      unpricedModels.length === 0
        ? null
        : `Cost excludes ${unpricedTokens} tokens from models without a price: ${unpricedModels.join(", ")}.`,
  };
}

/**
 * Tokens of one agent inside a trace, priced per model when a price table is
 * given (an agent can switch models between turns).
 */
export function usageOfAgent(trace: ReconstructedTrace, agentId: string, price?: (usage: Usage) => Usage): Usage {
  return usageOfTrace({ ...trace, records: trace.records.filter((record) => record.agentId === agentId) }, price).usage;
}
