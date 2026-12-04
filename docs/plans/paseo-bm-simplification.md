# Plan — Simplification: one coordinator, one authority rule, an enforced session size

| Field | Value |
|---|---|
| Status | Active |
| Date | 2026-12-03 |
| Owner | hieu.nt10 |
| Decision | [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) |
| Tracking | Beads labelled `feature:simplification` |

## 1. Goal and how it is measured

The product turns an owner's goal into a mission. Its Main runs the mission as a sequence of requests in the right repositories, and Workers deliver each request on the mission's branch, with tests and, for Medium and Large work, review. The owner is asked only what only they can decide, with as few tokens and messages as the work allows.

Measures, each before and after, on the evaluation suite and on a week of field use after install:

- **Owner attention:** owner cards and owner messages per finished request.
- **Tokens:** Worker and Main tokens per finished request, and Main turns per finished request.
- **Stuck work:** time from a stall to the Worker's next turn, and stalls left alone 24 hours.
- **Quality:** scenario outcomes, the share of finished requests verified by the gate, and the blocking findings review catches.

## 2. Impact assessment (field data, 2026-10-02 to 2026-12-03)

### 2.1 Decisions: who answers

| Today | Count | Under a strict "effects are always the owner's" rule |
|---|---|---|
| Answered by the Main | 228 | 118 would go to the owner (security 41, data 31, release 17, cost 11, dependency 11, environment 7) |
| Answered by the policy | 103 | 71 to the owner (46 cost, 37 of them retired review-budget cards) |
| Orchestrator `o:` questions | 51 | disappear |
| Owner `q:` answers | 179 | 47 move to the Main (scope, preference, reversible-technical) |

The strict rule would add about 95 owner cards over the period, with peaks of 18 to 26 a day. Each card would then wait the owner's median 9 minutes instead of the Main's 0.3 minutes. That makes the owner a bottleneck, so ADR-053 decision 3 keeps a three-position switch per mission and maps today's levels onto it. Nothing moves to the owner unless the owner turns the switch down. Retiring the Orchestrator's questions removes 51 cards.

New missions start where the owner's 0.9.0 repository policy implied, so the upgrade moves no new card to the owner either. At the upgrade, paseo-bm reads `<data>/autonomy/policy.json` once and never writes it, and keeps the start in `missions/autonomy.json` (`newMissions`, written once; 0.9.0 ignores the field):

- `effects` when every repository the policy names delegates all six effect classes (security, data, release, cost, dependency, environment) — the owner's five repositories at Full auto;
- `technical` when it delegates technical classes but not all six effect classes, when it names no repository, and on a fresh install with no policy;
- `owner` when it delegates nothing (Hands-on, Co-pilot).

`missions.create` uses that start unless the owner picks another in New mission, which shows it; `effects` picked there, when it is not the start, asks for confirmation.

### 2.2 Cross-mission work

| Route | Count | How it went |
|---|---|---|
| Mission-to-mission links | 27 | 19 never closed, 10 never answered. 7 were governor fallout and 4 plugin bugs, neither of which survives. That leaves about 3 a week (peak 9), all through the owner |
| Project-route links | 16 | All on 9–10 October, before missions existed |

The owner's card has three options: send it to the other mission's Main as a request, add the repository here, or not now. That is one tap per item, and the old route left half its asks unanswered.

### 2.3 Stuck work

| What happened after a stall alert (67) | Count | Time |
|---|---|---|
| Nothing until the alert aged out | 23 | about 24 h |
| The Worker resumed by itself | 19 | p50 2 min |
| The Main told the Worker | 14 | p50 7 min |
| A reply or another agent moved it | 10 | — |
| The plugin delivered an answer | 1 | 22 min |

The Orchestrator sent 9 unblock commands in two months. ADR-053 decision 2 replaces it with three steps run by code: prompt the Worker, then tell its Main, then alert the owner. The 23 requests left alone for 24 hours are the bottleneck this removes.

### 2.4 Session size

- Of 700 Worker sessions, 235 peaked above 180k and 86 between 120k and 180k. 208 passed 120k in their first turn.
- The turn-end rollover told Workers to roll over at a median of 509k.
- Turns above 180k are 62% of Worker turns and 88% of Worker tokens. Tokens per turn: 98k under 60k context, 302k at 90–120k, more than 1.3M above 180k.

| Rule | Worker tokens (15.2 B recorded) | Extra Worker creations |
|---|---|---|
| 180k enforced during the turn | 7.4–7.8 B | +391 (about 6 a day) |
| 120k enforced during the turn | 6.6–7.3 B | +663 (about 10 a day) |

The saving comes from enforcing a ceiling during the turn. Lowering it to 120k adds 7–11%. Each continuation inherits the line's slot and its review batches, and the plugin staffs it itself, so the owner and the Main add nothing.

The ceiling factor goes from 2 to 1.5 so that `now` comes at 180k of context. The same factor applies to the other figures, which is kept on purpose: `now` comes at 22.5 beads closed (was 30), 60 turns (was 80) and 75M tokens read (was 100M); the soft figures (15, 40, 50M) do not change.

### 2.5 Main load

The Main took 8.4 turns per finished request (median 35 a day per mission, peak 834). Of its 4,985 turns:

| Woken by | Turns |
|---|---|
| Main-to-Main link messages | 467 |
| Orchestrator commands | 223 |
| Overlap signals | 138 |
| `received` and `beads-done` reports | 561 |
| Finished and blocked reports | 1,571 |
| The owner | 825 |

Removing links and the Orchestrator, turning intermediate reports into notes, and keeping overlap signals only for lanes the owner opened takes about a third of the Main's turns away. That brings it to about 5 per finished request.

## 3. Each flow before and after

| Flow | Before | After | Load moved to |
|---|---|---|---|
| The owner gives work | Main delegates; the Orchestrator may re-plan | Main delegates under the line | nobody |
| A Worker asks | Policy, Main, Orchestrator or owner, by a 9×3 matrix and mission cells | The Main or the owner, by the mission's switch | none at today's settings |
| A Worker stalls | Governor ladder through the Orchestrator; 23 left alone for 24 h | Prompt the Worker, then the Main, then the owner | Main: one notice per stall |
| A session grows | Turn-end rollover at 180k, reached at a median 509k | Steered in-turn at 120k and at 180k | plugin, not agents |
| Review | Unchanged | Unchanged | — |
| Finish and the next step | Gate, line | Unchanged | — |
| Push | Integration card | Unchanged | — |
| Work for another mission | A link, often unanswered | An owner card with three options | owner, about 3 a week |
| Provider failure | Main or Orchestrator | Main; the owner outside a mission | owner: rare |
| A Worker waits on a permission | No alert of its own | Inbox alert at once | owner (their permission anyway) |
| Old agents | Outdated alerts; Orchestrators kept | Outdated Mains handed over; Orchestrators retired and archived | — |
| The owner reads progress | Inbox, Missions, five Projects tabs, Metrics | Inbox, a mission page with requests and beads | — |

## 4. Bottleneck guards

1. **The owner.** Decision routing is preserved by the switch (§2.1). Cross-mission work is about 3 cards a week. The stall alert comes only after the Main has had its notice. The permission alert is the owner's own prompt.
2. **The Main.** It has about a third fewer turns. A stall notice is sent once per stall. Continuations are staffed by paseo-bm, and the Main gets a note, not a turn.
3. **The sequential slot.** A continuation and a peer answer follow the running step. Nothing new waits behind a rollover.
4. **Worker creation.** About 10 a day more, created by paseo-bm. Archiving finished agents keeps the list short.
5. **The steer.**
   - If Paseo refuses to steer, the turn-end check still applies, and the plugin retries at the Worker's next tool call or turn end, never more than once a minute per Worker.
   - A steer the provider refuses replaces the running turn, `soft` included. Paseo's send offers only `interrupt` or `steer`, and no agent capability tells beforehand whether a steer will be refused, so a refused `soft` cannot be made to wait for the turn end; the steer's guards (delivery line design §19.5) keep out every refusal a public signal shows.
   - `now` is never deferred for a review (ADR-046): a Worker whose review has no verdict yet still gets it, and its `finished` with `remaining` carries the batch onto the continuation. Worker handoff is removed (ADR-053 decision 6).
6. **Upgrade.**
   - Running Orchestrators are relabelled retired and archived.
   - Tools that were removed return a refusal that names the replacement.
   - Open `o:` and `h:` cards are withdrawn.
   - Open cross-mission links are closed, and both sides are told.
   - Mission levels convert to the switch.
7. **Rollback to 0.9.0.** It reads the switch as its old mission level and the closed links as closed. Coordination keys that the plugin itself switched off are still written, so 0.9.0 does not turn them back on.
   - Every `coordination.set` carries the sections only 0.9.0 reads (`governor`, `advice`, `guard`) through unchanged and writes the P1 rollover defaults, so 0.9.0 reads `rollover.contextTokens` 120,000 and `rollover.ceilingFactor` 1.5 as stored values, not its own 180,000 and 2.
   - One known loss: 0.9.0 cannot read a cross-mission card's `mission-ask` action. It drops such a card when it reads the mission's decisions, and may reuse its id. These cards come about 3 a week. Answer or dismiss them before rolling back.

## 5. Phases

Replacement before deletion: no step leaves a flow without an owner. One agent at a time holds the shared files: `index.server.ts`, `bm-tools.ts`, `bm-tool-names.ts`, `roles/*.md`, `role-instructions.ts`, `decisions.ts` and `retired-names.test.ts`.

| Phase | Outcome | Needs | Proof | Status |
|---|---|---|---|---|
| P0 | Shared helpers moved out of modules that will be removed; removed tools return a refusal | — | Typecheck and tests; nothing in behaviour changes | Done, released in 0.9.1 |
| P1 | Session size enforced in the turn: steer at 120k (`soft`) and 180k (`now`); default 120k; Worker compaction and handoff removed | P0 | Rollover tests for steer and refusal paths | Done, released in 0.9.1 |
| P2 | Authority: one rule, three-position mission switch, conversion, switch on the mission page; `f:` outside a mission goes to the owner | P0 | Decider tests covering every class and position; conversion tests | Done, released in 0.9.1 |
| P3 | Stuck work in three steps; permission-waiting alert | P0 | Stall tests: prompt, then notice, then alert, then clear | Done, released in 0.9.1 |
| P4a | Action boundary removed | P2 | Tests; no `h:` cards remain | Done, released in 0.9.1 |
| P4b | Projects screen removed; mission page lists requests and shows beads per repository | P0 | Client model tests; screens checked in the preview harness | Done, released in 0.9.1 |
| P4c | Cross-mission and project-route links removed; owner card with three options | P2 | Peer tests; the card's options carried out | Done, released in 0.9.1 |
| P5 | Orchestrator, governor ladder, splits, conflicts, danger watch, Why? removed; live Orchestrators retired; the rest of the autonomy policy removed | P2, P3, P4a | Full verify; no import of a removed module | Done, released in 0.9.1 |
| P6 | The Main wakes only for its work; settings reduced to switches; Tools & skills into Settings; metrics and insights out of the product; legacy migrations, dead RPCs and noisy alerts removed | P5 | Tests; settings migration tests | Done, released in 0.9.1 |
| P7 | Roles (Main, Worker, Reviewer), the PRDs merged into one, designs, GUIDE, ADR statuses | P6 | Docs link check; role tests | Done, released in 0.9.1 |
| P8 | Verify, independent review, evaluation suite (S1, S2, S4; three runs each, before and after) | P7 | Scorecards; this plan's measures | Verify, review and suite done ([eval baseline §9](../operations/paseo-bm-eval-baseline.md#9-simplification-before-and-after-adr-053-2026-12-04)); released in 0.9.1; the screens' visual check and a week of field measures remain |

P1, P2 and P3 can run in parallel once P0 is done, if one agent holds the shared files. P4a, P4b and P4c can run in parallel. Release is the owner's decision after P8.

## 6. Risks

- **A continuation loses what was in the session.** The brief carries the request, the previous step's result and what remains. Review batches carry over (ADR-045 decision 10). The evaluation suite's Large scenario checks the outcome.
- **A Main that answers effect questions can be wrong.** That is where the owner put it. They can turn the switch down, or correct an answer (`r:`).
- **Removing the boundary leaves no hold before an action runs.** It was never on. The integration card still gates pushes, and Paseo's own permission prompts remain.
