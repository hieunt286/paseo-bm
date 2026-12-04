# ADR-053 — One coordinator, one authority rule, an enforced session size

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2026-12-03 |
| Owner | hieu.nt10 |
| Supersedes | The Orchestrator and governor of [ADR-013](ADR-013-orchestrator-assess-and-nudge.md), [ADR-014](ADR-014-orchestrator-agent-proposes-owner-approves.md), [ADR-016](ADR-016-orchestrator-coordinates-workers-live.md), [ADR-021](ADR-021-orchestrator-measured-coordination-controller.md), [ADR-029](ADR-029-missions-mains-and-a-process-governor.md) decisions on the governor, [ADR-032](ADR-032-one-governor-a-mission-per-wake.md); the per-project policy of [ADR-018](ADR-018-calibrated-autonomy-per-class.md), [ADR-023](ADR-023-delegation-without-eligibility.md), [ADR-025](ADR-025-autonomy-levels.md); the action boundary of [ADR-019](ADR-019-action-boundary-permission-events.md); links between projects and between missions of [ADR-028](ADR-028-projects-ask-each-other-through-the-plugin.md); Worker compaction and handoff of ADR-021; the Projects screen |
| Keeps | Missions, Mains and Workers; the supervised line (ADR-045, ADR-047); review (ADR-035, ADR-041); rollover (ADR-035, ADR-036, ADR-046, ADR-051); delivery (ADR-042, ADR-044); repository identity (ADR-043, ADR-047); integration and the push grant; fallback (ADR-022, ADR-040); archiving finished agents (ADR-049); lean roles (ADR-052) |
| Sources | Owner's chat of 2026-12-03: the six decisions ("Tôi đồng ý với cả 6 yêu cầu") and the instruction to assess the impact first and create no bottleneck; field data of `~/.paseo-bm`, 2026-10-02 to 2026-12-03 (simplification plan §2) |
| Plan | [Simplification](../plans/paseo-bm-simplification.md) |

## Context

The field data shows a small core doing the work and a ring of mechanisms around it that are idle, overlapping or ineffective (plan §2):

- Workers spend 93% of tokens, 99.5% of all tokens are cached context, and the 180k rollover is not enforced. Rollover is only checked at a turn's end, so Workers reached a median 509k before being told to roll over. Turns above 180k are 62% of Worker turns and 88% of Worker tokens.
- The Orchestrator woke 338 times, mostly in October, and has been idle since 2026-11-20. Its governor steps met their target 16% of the time.
- Stuck work is a real bottleneck: 23 of 67 stalled requests saw nothing happen for 24 hours.
- Unused mechanisms: the action boundary (0 holds), challenger predictions (0), precedents (0 applied), coordination settings changed by the owner (0), Worker handoff and compaction (off since 2026-10-22), links between projects (none since 2026-10-10).
- A third of the Main's turns come from Main-to-Main link messages, Orchestrator commands, overlap signals and intermediate reports.

## Decision

1. **The Main is the only coordinator.** The Orchestrator agent, the governor's ladder (nudge, re-plan, arbitration), mission splits and merges, cross-mission conflicts, the worker danger watch and the "Why?" chains are removed.
2. **Stuck work is handled by code, in three steps, with no agent turn of its own.**
   - A request whose Worker is idle without a report gets one prompt to report its state.
   - A request still stalled gets one notice to its Main, with what it waits on.
   - A request still stalled after that gets an Inbox alert, which clears when work resumes.
   - A Worker waiting on a permission request raises an Inbox alert at once.
3. **One authority rule, with one switch per mission.**
   - Always the owner's, whatever the switch:
     - pushing or opening a merge request on the forge (the integration card);
     - a fact only the owner knows;
     - the Main's own questions to the owner.
   - The mission's switch has three positions:
     - **Owner answers all.**
     - **Main answers technical questions**: scope inside the mission's goal, preference, reversible-technical.
     - **Main answers technical and effect questions**: also security, data, release, cost, dependency, environment, choosing only an option that carries no effect.
   - Whatever the position, an option that carries an effect is the owner's to choose: a question whose every option carries one goes to the owner. The Main's answer grants nothing.
   - New missions start at the position the owner's earlier repository policy implied: *technical and effects* when it delegated every effect class in every repository it named, *owner answers all* when it delegated nothing, and *technical* otherwise and on a fresh install. Otherwise, effect questions the Main answers today would move to the owner with every new mission. Existing missions keep what they have: a mission level of 4, or effects delegated, maps to *technical and effects*. Levels 2 and 3 map to *technical*. Levels 0 and 1 map to *owner answers all*.
   - The Main creates Workers inside the line's rules. Adding a repository to a mission stays the owner's card.
   - The owner can still correct a Main's answer (`r:`). A fallback incident goes to its mission's Main, or to the owner when the request has no mission.
   - The per-project policy matrix, levels, challenger, precedents, agreement ledger and shadow mode are removed. Project memory keeps the owner's standing decisions.
4. **No action boundary.** Safety rests on the role's limits, review, the integration card for anything that leaves the machine, and the owner's own permission prompts in Paseo.
5. **Links only inside a mission.** Worker-to-Worker and Worker-to-Main links stay. Work for another mission goes to the owner, as a card with three options:
   - send it to that mission's Main as a request;
   - add the repository to this mission;
   - not now.
6. **Session size is enforced during a turn.** While a Worker runs, paseo-bm reads its context.
   - At `rollover.contextTokens` (now 120k) it steers `BM-ROLLOVER soft` into the running turn.
   - At `rollover.ceilingFactor` × that (180k) it steers `BM-ROLLOVER now`.
   - The turn-end check stays.
   - Worker compaction and handoff are removed: rollover is the one way a Worker's session stays small. A Main is still compacted.
   - **A chain that makes no progress stops.** If two size continuations in a row close no bead, change no file and make no commit, no third one opens. The request's Main is told that the step does not fit a session, and the owner gets an Inbox alert.
7. **The Main wakes for what it acts on.** That is a finished or blocked report, a question to decide, the owner's words, a stall notice, or a fallback. `received` and `beads-done` become notes read at its next turn.
8. **Screens: Inbox, Missions, Settings.**
   - The Projects screen is removed. A mission page lists its requests and shows each repository's beads.
   - Tools & skills moves into Settings.
   - Coordination settings shrink to the owner's switches:
     - the supervised line;
     - archiving finished agents;
     - the rollover size.
   - Each role's model and fallback stay in Settings. Review of Medium and Large work stays always on: it is not a setting.
   - Every other key becomes a constant.
   - Metrics, Insights and the programme's metric engine leave the product. The evaluation suite keeps its own copy under `scripts/eval/`.

## Consequences

- **Fewer decisions for the owner.** Decisions do not move to the owner unless a mission's switch says so. The Main's 30-second answers stay where the owner delegated them. Removing Orchestrator questions (51) and retired budget cards takes cards away.
- **Cross-mission work goes through the owner.** Measured at about 3 cards a week; the old links were left unanswered 10 times out of 27.
- **About a third fewer Main turns.** Main-to-Main links, Orchestrator commands, overlap signals and intermediate reports are gone.
- **About half of Worker tokens saved.** This is the field model's estimate from enforcing the session size (plan §2.4). It adds about 6 to 10 Worker creations a day, which the plugin staffs itself, inheriting the line's slot and the review batches.
- **Removed:** about a third of the plugin's code and tests. Data of the removed mechanisms is ignored, then deleted by the cleanup. A rollback to 0.9.0 reads the converted mission switch as its mission level.
