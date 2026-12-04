/**
 * What a recorded turn's token counts mean (run note 2026-09-30 §4; autonomy
 * design §G.2): which provider's counting it follows (`tokenProviderOf`),
 * whether its input includes its cached tokens (`inputIncludesCached`,
 * `freshInputTokensOf`), and its tokens read and context (`turnTokensOf`).
 * The trace usage figures, the Main's compaction threshold and the rollover's
 * request reading use them; the evaluation suite's metric engine
 * (`scripts/eval/eval-metrics/`) reads turns with the very same rules.
 *
 * `shared/`, pure: no Node and no React Native imports.
 */
import type { Evidence, TraceRecord } from "./contracts";

/** The provider whose token counting a turn follows (run note 2026-09-30 §4). */
export const TOKEN_PROVIDERS = ["claude", "codex", "opencode", "unknown"] as const;
export type TokenProvider = (typeof TOKEN_PROVIDERS)[number];

/**
 * The provider whose token counting a turn follows. A record keeps its
 * provider alias (`bm-worker`), not the alias's base, so the model id is the
 * sign: OpenCode names its models `<provider>/<model>`; Claude's start with
 * `claude` (or are Claude Code's `opus` / `sonnet` / `haiku`); Codex's are
 * OpenAI's (`gpt-…`, `o3`, `codex-…`). A snapshot naming one of the three as
 * its provider is taken at its word. Anything else is unknown.
 */
export function tokenProviderOf(record: Pick<TraceRecord, "runtime" | "usage">): TokenProvider {
  const provider = record.runtime?.provider ?? null;
  if (provider === "claude" || provider === "codex" || provider === "opencode") return provider;
  const model = (record.runtime?.model ?? record.usage?.model ?? "").trim().toLowerCase();
  if (model === "") return "unknown";
  if (model.includes("/")) return "opencode";
  if (/^claude(?:-|$)|^(?:opus|sonnet|haiku)(?:$|[-[])/.test(model)) return "claude";
  if (/^(?:gpt|codex)(?:-|$)|^o\d/.test(model)) return "codex";
  return "unknown";
}

/**
 * Whether a usage's `inputTokens` already include its `cachedInputTokens`.
 *
 * The rule (run note 2026-09-30 §4; checked again on the field 2026-10-21 →
 * 22, 5,320 turns with a reported context):
 * - **Codex** reports the cached tokens inside its input (OpenAI's usage
 *   shape), so its tokens read are `inputTokens` alone and input + cached
 *   would count the cache twice.
 * - **Claude and OpenCode** report the two apart: tokens read are input +
 *   cached.
 * - **Unknown provider**: the usage's shape decides. Codex's reported context
 *   is its last call's input + output exactly (2,232 of 2,262 field turns), so
 *   cached tokens with `contextUsed === inputTokens + outputTokens` are inside
 *   the input. No Claude turn had that shape (0 of 3,058), and any other shape
 *   reads as apart, as before.
 *
 * Codex's counts are its last model call's only: the plugin sees the agent's
 * `lastUsage` at the turn end and no per-step usage (`usage_updated` reaches
 * no plugin hook), so a Codex turn is never summed over its steps.
 */
export function inputIncludesCached(usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number; contextUsed?: number }, provider: TokenProvider): boolean {
  if (provider === "codex") return true;
  if (provider === "claude" || provider === "opencode") return false;
  return usage.cachedInputTokens > 0 && usage.contextUsed !== undefined && usage.contextUsed === usage.inputTokens + usage.outputTokens;
}

/**
 * A turn's input tokens that were NOT read from cache (`inputIncludesCached`
 * says when the cache is inside the input and is taken out). Every sum and
 * every price adds `cachedInputTokens` beside this, never beside the raw
 * count, or a Codex turn's cache is counted twice.
 */
export function freshInputTokensOf(record: Pick<TraceRecord, "runtime" | "usage">): number {
  const usage = record.usage;
  if (usage === null) return 0;
  return inputIncludesCached(usage, tokenProviderOf(record)) ? Math.max(0, usage.inputTokens - usage.cachedInputTokens) : usage.inputTokens;
}

// ── What a turn's counts mean (run note 2026-09-30 §4) ──────────────────────

/** What a turn's reported tokens cover: every model call of the turn, or its last call only. */
export type TokenCoverage = "turn" | "last-call" | "unknown";

export const TOKEN_COVERAGE: Readonly<Record<TokenProvider, TokenCoverage>> = { claude: "turn", codex: "last-call", opencode: "last-call", unknown: "unknown" };

/** A handoff brief's size (§G.6); a `BM-STATE` brief holds at most as many characters. */
export const BRIEF_CHARACTERS = 6_000;

/** What one turn's usage says about tokens and context (§G.2 Derived). */
export interface TurnTokens {
  provider: TokenProvider;
  coverage: TokenCoverage;
  /**
   * Tokens read in the turn: input + cached — Codex's input alone, its cached
   * tokens being part of it (`inputIncludesCached`). On Claude the whole
   * turn's; on Codex and OpenCode the last model call's. null without usage;
   * 0 for a repeated turn.
   */
  tokensRead: number | null;
  /** The turn repeated its agent's previous counts: OpenCode keeps them over a turn with no model call. */
  repeated: boolean;
  /**
   * The model calls `tokensRead` covers: 1 on a last-call provider; else the
   * tool calls + 1 — without `toolCalls`, a lower bound from the turn's shell,
   * file and sub-agent evidence (`callsExact` false).
   */
  calls: number;
  callsExact: boolean;
  /**
   * The context at the turn's end: `contextUsed` when reported; else an
   * estimate — tokens read ÷ (tool calls + 1), or a last-call provider's tokens
   * read as they are. null when neither can be had.
   */
  context: { tokens: number; basis: "reported" | "estimated" } | null;
  /** `context` ÷ the reported window; null without both. */
  contextShare: number | null;
}

/** Evidence that stands for one tool call each: a lower bound on a turn's tool calls when `toolCalls` was not recorded. */
const TOOL_CALL_EVIDENCE: ReadonlySet<Evidence["kind"]> = new Set(["shell", "file", "agent"]);

/**
 * One turn's tokens and context. `previous` is the same agent's turn before it
 * that had usage: an OpenCode turn with no tool call repeating its counts
 * exactly made no model call (run note §4, its `/compact` turn).
 */
export function turnTokensOf(record: TraceRecord, previous: TraceRecord | null = null): TurnTokens {
  const provider = tokenProviderOf(record);
  const coverage = TOKEN_COVERAGE[provider];
  const lastCall = coverage === "last-call";
  const toolCalls = record.toolCalls ?? record.evidence.filter((evidence) => TOOL_CALL_EVIDENCE.has(evidence.kind)).length;
  const calls = lastCall ? 1 : toolCalls + 1;
  const callsExact = lastCall || record.toolCalls !== undefined;
  const usage = record.usage;
  if (usage === null) return { provider, coverage, tokensRead: null, repeated: false, calls, callsExact, context: null, contextShare: null };
  const before = previous?.usage ?? null;
  const repeated =
    provider === "opencode" &&
    (record.toolCalls ?? 0) === 0 &&
    before !== null &&
    usage.inputTokens + usage.cachedInputTokens + usage.outputTokens > 0 &&
    usage.inputTokens === before.inputTokens &&
    usage.cachedInputTokens === before.cachedInputTokens &&
    usage.outputTokens === before.outputTokens;
  const tokensRead = repeated ? 0 : inputIncludesCached(usage, provider) ? usage.inputTokens : usage.inputTokens + usage.cachedInputTokens;
  let context: TurnTokens["context"] = null;
  if (!repeated) {
    if (usage.contextUsed !== undefined) context = { tokens: usage.contextUsed, basis: "reported" };
    else if (lastCall) context = { tokens: tokensRead, basis: "estimated" };
    else if (callsExact) context = { tokens: Math.round(tokensRead / calls), basis: "estimated" };
  }
  const contextShare = context !== null && usage.contextMax !== undefined ? context.tokens / usage.contextMax : null;
  return { provider, coverage, tokensRead, repeated, calls, callsExact, context, contextShare };
}
