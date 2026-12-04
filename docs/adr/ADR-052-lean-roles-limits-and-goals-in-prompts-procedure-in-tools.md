# ADR-052 — Lean roles: limits and goals in the prompts, procedure in the tools

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2026-12-03 |
| Owner | hieu.nt10 |
| Amends | The role files' "rules in prose" approach of [ADR-006](ADR-006-role-registration.md) and the role-content budgets of the base design §10, for what the roles must say; [ADR-045](ADR-045-a-mission-runs-as-a-supervised-line-of-approved-steps.md) decision 12 ("quiet checks … without pipes or redirections"), for redirections |
| Keeps | The five limits of each role, the action boundary (ADR-019), review (ADR-035, ADR-041), the supervised line (ADR-045) and every check a tool already enforces |
| Sources | Owner's chat of 2026-12-03 ("Tôi đồng ý với các đề xuất này và hãy sửa lại cho phù hợp để hệ thống gọn nhẹ hơn"), on the measured cost of the role files and tool descriptions |
| Tracking | Beads labelled `feature:lean-roles` |

## Context

Every agent turn re-reads what paseo-bm puts in its context. Measured on 0.9.0, with about 4 characters a token:

- a Worker reads about 4.2k tokens of role and 5.1k of tool descriptions; `bm_report` alone is about 2.2k;
- a Main reads 2.4k of role and 9k of tool descriptions;
- a Reviewer reads 1.7k plus 0.4k, and an Orchestrator 1.5k.

Much of it is procedure that a tool already checks or could explain when it refuses, rules added one incident at a time, text the role and the tool description both carry, and rules that bend the agent to a parser. Current models follow goals and limits well and learn a procedure best at the moment it matters.

## Decision

1. **A role says who the agent is, its goal, its limits and its judgement calls.** The safety limits stay word for word in meaning. Procedure leaves the role when a tool enforces it, explains it on refusal, or another rule already covers it.
2. **A tool description says what the tool does, when to call it, and what each field means.** Procedure and edge cases go into the text the tool returns when it refuses or warns, which reaches the agent exactly when it needs it.
3. **The plugin bends to the agent, not the reverse.** Evidence detection accepts a check run with redirections (`> log`, `2>&1`): they keep the command's exit code. A named check matches a run of it that adds only `--` and output-only flags (`OUTPUT_FLAGS`: reporter, format, `--pretty`, `--silent`, colour, `--verbose`, log level; not ESLint's `--max-warnings`, `--quiet` or `-q`, which change the outcome), a run behind one runner wrapper (`npx`, `pnpm exec`, `yarn exec`, `yarn`), and a run after a leading `cd` or `pushd` into the workspace folder only. Any other `cd`, an extra path, a test filter or any other flag runs less or something else, so it is no match. A piped check still proves nothing, because the pipe returns the last command's exit code: the role says so in one line. Rules that only make an off-by-default mechanism work, such as naming a scratch folder literally for the action boundary, move into that mechanism's own message: the boundary's deny of a write held outside the workspace teaches it, and a Worker's `Action boundary: on` facts line says it in one clause.
4. **Nothing is dropped silently.** Each rule removed from a role or a description is either enforced by code, taught by a refusal, covered by a rule that stays, or listed as dropped in the change's review.
5. **Measured before and after.** The sizes of each role's prompt and tools, and the evaluation suite's scenarios S1 and S2 on an isolated daemon (tokens, turns, outcome), are measured on 0.9.0 and on the result. Measured on 2026-12-03 ([evaluation baseline](../operations/paseo-bm-eval-baseline.md) §8): the role files and the bound tool faces together shrank by 27 % (Worker), 29 % (Manager), 15 % (Reviewer) and 32 % (Orchestrator). One suite run each: S1 correct before and after, S2 not correct before and after for the same reason (the Worker sized it Small and made no bead); tokens per finished request S1 324,746 → 384,024, S2 348,601 → 319,626 — inconclusive, since run-to-run variance exceeds the effect.

## Consequences

- Smaller fixed context for every turn of every agent, and fewer rules competing for the model's attention.
- More of the teaching moves into refusal and warning texts, which tests already pin; a refusal is now also documentation.
- Role-content tests change with the roles: each pinned phrase either stays, follows its rule into a tool, or goes with a rule listed as dropped.
- Measured with three suite runs each ([evaluation baseline](../operations/paseo-bm-eval-baseline.md) §8.1): no outcome changed (S1 3/3, S2 0/3 on both builds); the context every model call starts from fell by about 5.4k tokens for a Main and 3.4k for a Worker, with no overlap between the builds; totals per request still follow the number of calls an agent makes.
