# paseo-bm 0.9.1

The mission's Main is now the only coordinator. One switch per mission decides which questions the Main may answer. A Worker's session is held to its size while the Worker runs. The agent roles are shorter: they keep their limits and goals, and the tools carry the procedure.

## What this version brings

### One coordinator

- **The Orchestrator is gone.** On the first start, running Orchestrators are relabelled "retired" and archived. Its open cards (`o:`, split, merge and arbitration) are withdrawn.
- **Other mechanisms removed:** the governor's ladder (nudge, re-plan, arbitration), mission splits and merges, cross-mission conflicts, the Worker danger watch and the "Why?" chains.
- **Removed tools still answer, with a refusal** that names what replaces them.

### Stuck work in three steps

Stuck work is handled by code; no agent turn is spent on it.

1. A Worker idle for 5 minutes without a report gets one prompt to report its state.
2. If the request is still stalled 15 minutes later, its Main gets one `BM-SIGNAL stalled` notice that says what the request waits on.
3. If it is still stalled 30 minutes after that, the Inbox shows an alert. The alert clears when work resumes.

A Worker that waits on a permission request raises an Inbox alert at once.

### One switch per mission

Each mission has a switch with three positions:

- **Owner answers all.**
- **Main answers technical questions:** scope inside the mission's goal, preference, and reversible technical choices.
- **Main answers technical and effect questions:** also security, data, release, cost, dependency and environment.

What the switch never hands to the Main:

- **Effects:** whatever the position, the Main only picks an option that carries no effect. A question whose every option carries an effect goes to the owner.
- **Always the owner's:**
  - pushing or opening a merge request (the integration card);
  - a fact only the owner knows;
  - the Main's own questions.
- **Corrections:** the owner can still correct a Main's answer (`r:`).

Where each mission starts:

- **Existing missions** convert from their level:
  - level 4, or effects delegated, becomes *technical and effects*;
  - levels 2 and 3 become *technical*;
  - levels 0 and 1 become *owner answers all*.
- **New missions** start where the earlier repository policy pointed:
  - *technical and effects* when it delegated every effect class in every repository;
  - *owner answers all* when it delegated nothing;
  - *technical* otherwise, and on a fresh install.
  
  The New mission form shows that position, and you can change it there or on the mission page.

A provider fallback outside a mission now goes to the owner.

The per-project policy matrix, autonomy levels, challenger, precedents, agreement ledger and shadow mode are removed. Project memory keeps the owner's standing decisions.

### No action boundary

- The held-action layer and its `h:` cards are removed.
- Safety rests on four things: the roles' limits, review, the integration card for anything that leaves the machine, and Paseo's own permission prompts.

### Links only inside a mission

- Worker-to-Worker and Worker-to-Main links stay.
- Cross-mission links and project-route links are closed on the first start, and both sides are told.
- Work for another mission now reaches the owner as an `m:` card with three options:
  - send it to that mission's Main as a request;
  - add the repository to this mission;
  - not now.

### Session size, enforced during the turn

- **During the turn.** While a Worker runs, paseo-bm reads its context:
  - at `rollover.contextTokens` it steers in `BM-ROLLOVER soft`;
  - at 1.5 × that it steers in `BM-ROLLOVER now`.
  
  The default threshold is now 120k, where it was 180k. The `now` ceiling is now 1.5 × every rollover figure, where it was 2 ×; that covers beads closed, turns and tokens read. The check at turn end stays.
- **Rollover is the one way a Worker's session stays small.** Worker compaction and handoff are removed. A Main is still compacted.
- **A chain that makes no progress stops.** Two size continuations in a row that close no bead, change no file and make no commit stop the chain. The Main is told and the Inbox shows a `rollover-stopped` alert.

### The Main wakes for what it acts on

- These wake the Main: a finished or blocked report, a question, the owner's words, a stall notice, or a fallback.
- These become notes the Main reads at its next turn:
  - a Worker's `received` and `beads-done`;
  - the opening of a size continuation.
- A Medium or Large `received` reaches the Main as a note, and a later note never replaces it. Its goal and acceptance come first, so the Main checks them against the owner's words.

### Screens: Inbox, Missions, Settings

- **Projects is removed.** A mission page lists its requests and shows each repository's beads.
- **Metrics and Insights** leave the product. The evaluation suite keeps its own copy of the metrics.
- **Tools & skills** is now a section of Settings.
- **Coordination settings** are down to three switches:
  - the supervised line;
  - archiving finished agents (the window is now a fixed 3 days);
  - the rollover size.
  
  Each role's model and fallback stay in Settings. Review of Medium and Large work is always on.

### Lean roles and tools

- **Role files** keep who the agent is, its goal, its limits and its judgement calls. Procedure moved into the tools, and the tools teach it when they refuse or warn.
- **Tool descriptions** say what the tool does, when to call it and what each field means.
- **Evidence detection is more lenient.** A check still counts when it is run:
  - with a redirection (`> log`, `2>&1`);
  - with `--` and output-only flags (reporter, format, colour, verbosity, log level);
  - behind one runner wrapper (`npx`, `pnpm exec`, `yarn exec`, `yarn`);
  - after a leading `cd` into the workspace folder.
  
  A filter, an extra path, or a flag that changes the outcome still does not count.

### Agent roles

- **Manager (`manager.md`, 1,620 → 1,291 words):**
  - It is the only coordinator.
  - It answers what its mission's switch gives it, and only options with no effect.
  - It reaches another mission only through the owner.
  - It reads Medium and Large `received` notes against the owner's words.
  - It acts on stall notices.
  - The Orchestrator's commands, the governor and cross-mission links are gone from the role.
- **Worker (`worker.md`, 2,760 → 1,954 words):**
  - Rollover is steered into the running turn.
  - Compaction, handoff and the action boundary are gone.
  - Procedure that a tool now enforces or teaches left the role.
- **Reviewer (`reviewer.md`, 1,059 → 916 words):** shorter, with the same limits and verdicts.
- **Orchestrator (`orchestrator.md`):** removed.

## What to know when upgrading

- **No migration or new dependency.** Data that the removed mechanisms wrote stays in the data folder and is ignored.
- **On the first start, paseo-bm:**
  - retires and archives running Orchestrators;
  - withdraws open `o:`, `h:`, split, merge and arbitration cards;
  - closes cross-mission and project-route links, and tells both sides;
  - converts each mission's level to the switch;
  - sets the position new missions start at.
- **Rollover settings.** A stored value equal to an old default (180k, 2 ×) is read as the new default (120k, 1.5 ×), because those values were written by the plugin, not chosen by the owner. Any other stored value is kept.
- **Running Workers.** A Worker whose context is already above 120k gets `BM-ROLLOVER soft` at its next check, or `now` above 180k.
- **Workload.** Expect more Worker creations, about 6 to 10 a day on a busy machine, because sessions roll over sooner. paseo-bm staffs them itself, and archiving finished agents keeps the list short.

## Rollback

Use `paseo plugin update paseo-bm --version 0.9.0`.

- **What 0.9.0 reads back:**
  - each mission's switch as its old mission level;
  - the closed links as closed;
  - the stored rollover values: 120k and 1.5 ×, unless you set others.
- **Settings stay as stored.** Every coordination section 0.9.0 reads is carried through unchanged.
- **One known loss:** 0.9.0 cannot read a cross-mission `m:` card. It drops the card when it reads the mission's decisions. Answer or dismiss these cards before rolling back.

## Evidence

- **Release verification:** type checks, lint, product tests, benchmarks, evaluation tooling and the generated package. The release workflow repeats these checks on Linux and macOS before trusted npm publication.
- **Tests and review:**
  - each phase of the change has tests that fail without it, including the stall steps, the switch and its conversion, the in-turn rollover and its stop, Main notes and the retirement of Orchestrators;
  - each phase passed an independent code review, and so did the whole change.
- **Evaluation:** scenarios S1, S2 and S4 were run three times each on 0.9.0 and on this version, on isolated daemons (evaluation baseline §9):
  - outcome quality held;
  - the Main no longer pushes on "No preference";
  - tokens were level in these short scenarios.
- **Upgrade:** this build was loaded on an isolated Paseo daemon over a copy of a real data folder, with no error. The Orchestrator was retired, links were closed, and levels were converted.

## Sources

[ADR-052](https://github.com/hieunt286/paseo-bm/blob/v0.9.1/docs/adr/ADR-052-lean-roles-limits-and-goals-in-prompts-procedure-in-tools.md) · [ADR-053](https://github.com/hieunt286/paseo-bm/blob/v0.9.1/docs/adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) · [Simplification plan](https://github.com/hieunt286/paseo-bm/blob/v0.9.1/docs/plans/paseo-bm-simplification.md) · [Evaluation baseline](https://github.com/hieunt286/paseo-bm/blob/v0.9.1/docs/operations/paseo-bm-eval-baseline.md)
