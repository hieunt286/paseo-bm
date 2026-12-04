# paseo-bm — Missions and their Mains: Technical Design

| Field | Value |
|---|---|
| Status | Active — how missions and their Mains work; edited in place. The governor (§9, §17, §20) is retired by [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) |
| Owner | hieu.nt10 |
| Requirements | [PRD](../product/paseo-bm-prd.md) REQ-184 → REQ-201, M-22 → M-30 |
| Decision | [ADR-029](../adr/ADR-029-missions-mains-and-a-process-governor.md); §20: [ADR-032](../adr/ADR-032-one-governor-a-mission-per-wake.md); §3.1: [ADR-034](../adr/ADR-034-each-mission-has-its-own-workspace.md); §9: [ADR-045](../adr/ADR-045-a-mission-runs-as-a-supervised-line-of-approved-steps.md) decision 9; §2.4, §4, §8, §9, §10, §20: [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) |
| Builds on | [base design](./paseo-bm.md) §7.3 (Manager), §7.4 (bindings), §7.14–§7.17 (registry, tools, outbox, peer links); [autonomy design](./paseo-bm-autonomy.md) Parts A, B, G. Extended by the [mission runtime design](./paseo-bm-mission-runtime.md) (the mission state, one authority, the Main's channel) and the [delivery line design](./paseo-bm-delivery-line.md) (placements, lanes, the line of steps). The retired Orchestrator's design is [archived](../archive/design/paseo-bm-orchestrator.md) |

Section numbers are cited by code; they are never renumbered.

## 1. Principles

1. **A request lives in the repo of its Worker.** Every per-workspace store — request registry, outbox, decisions and threads, traces, alerts and stall state — keeps its format and is keyed by **the Worker's repo workspace**. The Main is the request's owner (`managerId`), not its location. A mission's Worker works in the mission's placement of the repo (its worktree): request-level stores follow the placement, owner-level settings the repo key (delivery line design §3.1).
2. **A Main is found by its mission, never by a workspace.** For a mission's request, no lookup finds "the Manager of workspace W"; each finds "the Main of request R" through the mission roster (§2.3), or "the Main of mission M" through the mission store.
3. **A mission is data.** Everything a Main successor needs is in the mission store; nothing that must survive lives only in a Main's context.
4. **Agents write content; code creates, routes and delivers** (ADR-027). Mission changes the owner must approve settle only on the owner's own message, as `bm_answers` does.

## 2. Stores

All stores follow `data-files.ts` (`createJsonFileStore`: `0700` folders, `0600` files, atomic writes, one synchronous read–modify–write per change, a newer `schemaVersion` read as empty and never written, readers never throw). `setup.cleanup` deletes `missions/` and `memory/` with the rest (`CLEANUP_DELETES`).

### 2.1 Missions — `<data>/missions/<missionId>.json`

```ts
{ schemaVersion: 1,
  missionId: string,               // ^mis-[0-9a-f]{10}$ — stable; never shown alone
  code: string,                    // ^[A-Z][A-Z0-9]{1,7}$ — the owner's short code, unique among open missions
  name: string,                    // the owner's name, ≤ 80
  state: "open" | "closed",
  createdAt: string, closedAt: string | null,
  createdBy: "owner" | "orchestrator" | "legacy",              // "orchestrator": an older build's split
  parentMissionId: string | null, splitReason: string | null,   // an older build's split (§9.6, retired)
  legacyWorkspaceId: string | null,                             // a one-repo mission made from a per-workspace Manager (§3.6)
  mainId: string | null,
  mainHistory: Array<{ agentId: string, from: string, to: string | null, reason: "created" | "replaced" | "fallback" | "handoff" | "owner" }>,
  charter: {
    goal: string,                  // ≤ 4,000
    repos: string[],               // workspace ids in scope, ≥ 1 once confirmed
    nonGoals: string[],            // each ≤ 300, ≤ 20
    doneCriteria: Array<{ id: string /* D1… */, text: string /* ≤ 500 */,
                          status: "open" | "met" | "dropped", at: string | null, evidence: string | null /* ≤ 500 */,
                          metAt?: string /* when last met with evidence */ }>,
    budget: { requests: number | null, workers: number | null, reviewCalls: number | null, days: number | null } | null,
    confirmedAt: string | null },  // the owner confirmed the charter
  plan: { text: string /* ≤ 20,000 */, updatedAt: string | null },
  workspaceId?: string | null,     // its own workspace in the Mission-List project (§3.1)
  mergedInto?: string | null,      // a legacy mission an older build merged into another (mission runtime design §5.2)
  placements?: Placement[],        // its worktree per repo (delivery line design §3.2)
  repoAliases?: Record<string, string>,  // a live root workspace → its repo key (ADR-043)
  contracts: Array<{ id: string /* C1… */, title: string, providerRepo: string, consumerRepos: string[],
                     text: string /* ≤ 4,000 */, version: number, updatedAt: string, source: string,
                     status?: "proposed" | "agreed" | "superseded" | "withdrawn" /* absent = agreed */,
                     agreedBy?: Array<{ side, agentId, version, at }> }> }
```

Contracts ([delivery line design](paseo-bm-delivery-line.md) §9.2):
- A new contract, or a new version of one, is `proposed` unless the Main states `agreed`.
- An `agree` on a link at the current version is recorded in `agreedBy`. When both sides of the link have agreed, the contract becomes `agreed` and a journal `contract` line is written.
- A status-only change keeps the version.

- Text fields are masked with `redactText`.
- **Index.** `missions/index.json` keeps `{ missionId, code, name, state, mainId, repos, workspaceId }` per mission, and the `placements` and `repoAliases` maps (delivery line design §3.1), rewritten with each mission write, for lists, code and placement lookups. A missing or stale index is rebuilt from the mission files.
- A closed mission keeps its files; its Main is not replaced.

### 2.2 Journal — `<data>/missions/<missionId>.journal.jsonl`

Append-only, one line per event: `{ at, kind, by, text ≤ 500, ref? }` — kinds `charter`, `plan`, `criterion`, `contract`, `worker`, `link`, `decision`, `main`, `note`, and `governor` and `split-suggested`, which only older builds wrote. At most the newest 5,000 lines are kept. The journal is what a successor Main reads to see what happened; it is the source of no state.

### 2.3 Roster — `<data>/missions/<missionId>.roster.json`

```ts
{ schemaVersion: 1,
  requests: Array<{ requestId: string, workspaceId: string, createdAt: string,
                    workerIds: string[],          // newest last
                    topic: string,                // ≤ 120, the Main's one-line label
                    state: "active" | "finished" | "stopped" }> }
```

- Written at Worker creation (`create-worker.ts`: `bm_create_worker`, and a held step or a continuation paseo-bm starts), by a fallback Worker (`fallback-switch.ts`) and by the legacy migration (§3.6).
- **The request index.** `requestIndexOf(requestId)` → `{ missionId, workspaceId }` is built in memory from every roster (cached by mtime) and is how every Main-side lookup finds a request's repo.
- **Unique request ids.** `generate` (`request-registry.ts`) treats an id as taken when **any** workspace's registry or the request index holds it, so a Main creating Workers in two repos in one second gets two ids. The `req-YYYYMMDDTHHMMSSZ` format is unchanged.
- **The roster is the only source of mission membership.** The registry entry's `missionId` and the binding's `missionId` are caches written for speed: an older build drops unknown keys at its next write (base design §7.17.7), so every reader falls back to the request index when they are missing.

### 2.4 The mission's switch — `<data>/missions/autonomy.json`

```ts
{ schemaVersion: 1,
  missions: Record<missionId, { level: 0 | 1 | 2 | 3 | 4,
                                 cells: Record<MissionClass, { mode: "owner" | "delegate", at: string }> }>,
  newMissions?: { answers: "owner" | "technical" | "effects", source: "repo-policy" | "no-policy", at: string } }
type MissionClass = "proceed" | "staffing" | "scope-repo" | "answer-technical" | "answer-effects" | "split";
```

The file keeps 0.9.0's mission level format, so a rollback to 0.9.0 reads it as its level. It stores one thing: the mission's **switch** (ADR-053 decision 3), who answers its Workers' questions — `owner`, `technical` or `effects` (§8; `shared/autonomy.ts`, `mission-autonomy-store.ts`).

- **Read** with no write (`answerSwitchOf`): level 4, or `answer-effects` delegated → `effects`; level 2 or 3, or `answer-technical` delegated → `technical`; levels 0 and 1 → `owner`. A mission with no entry reads `technical` (`DEFAULT_ANSWER_SWITCH`). A file that cannot be used reads `owner`.
- **Written** only when the switch changes (`setSwitch`, through `mission.answer-switch` and a mission's creation), as cells 0.9.0 reads as a level (`cellsOfAnswerSwitch`): `owner` → `staffing` alone (level 0); `technical` → `proceed`, `staffing`, `answer-technical` (level 3); `effects` → level 4's cells, `scope-repo` and `split` included, so a mission moved off `effects` and back reads in 0.9.0 as the level 4 it was.
- **Where new missions start** (`newMissions: { answers, source, at }`, beside `missions`, written once): read from the owner's 0.9.0 repository policy, `<data>/autonomy/policy.json`, at the upgrade, never written — `effects` when every repository it names delegates all six effect classes, `owner` when it delegates nothing, else `technical`, and `technical` with no policy (autonomy design §B.2). A new mission starts there unless the owner picks another in New mission. 0.9.0 ignores the field and drops it at its next write; this build then reads the policy again.
- **The other cells decide nothing here:** the Main creates Workers whatever `staffing` says, adding a repository is always the owner's card whatever `scope-repo` says, and nothing reads `proceed` or `split`.

### 2.5 Project memory — `<data>/memory/<workspaceId>.json`

```ts
{ schemaVersion: 1,
  entries: Array<{ id: string /* mem-<10 hex> */, kind: "decision" | "precedent" | "fact" | "convention" | "contract",
                   text: string /* ≤ 1,000, masked */, source: string /* ≤ 300 */,
                   by: { role: "owner" | "main" | "worker" | "plugin", agentId: string | null, missionId: string | null },
                   at: string, supersedes: string | null, state: "active" | "removed" }> }
```

- **Automatic entries.** An owner's answered decision of a request in that repo adds a `decision` entry (`decision-store.ts` `rememberOwnerAnswer`): the memory keeps the owner's standing decisions. Owner precedents are retired (ADR-053 decision 3); the kind `precedent` stays in the schema and is no longer produced or shown.
- **Bounds.** At most 300 live entries per repo (`MAX_ACTIVE_MEMORY`). An `add` past 300 is refused with "curate the memory first (bm_memory remove)" (`MEMORY_FULL_REASON`); automatic entries past 300 replace the oldest automatic `decision` entry.
- **Scope and life** ([ADR-037](../adr/ADR-037-agents-are-given-a-bounded-context.md)): an entry also carries `scope?: "repo" | "mission"` and `subject?`. A `mission` entry of a closed mission, an entry whose subject a newer one names, and a mission fact older than 14 days are retired: computed at each read, never stored, reversible; an entry retired for 30 days becomes `removed` at the next write. The rules are the [delivery line design](paseo-bm-delivery-line.md) §18.1.

### 2.6 Peer links (ADR-028 store, extended)

A link carries `route: "project" | "ask-main" | "worker" | "mission"` (the `kind` field means work or question; a stored link without `route` reads as `project`) and `missionId: string | null` (the mission whose Main answers). **Links run only inside a mission** (ADR-053 decision 5):

| Kind | From → to | Opened by | Answered by |
|---|---|---|---|
| `ask-main` | a Worker → its own Main, about a target repo (`to.workspaceId`) | the Worker, `bm_ask_project` | the Main: `bm_link_workers` or `bm_create_worker` with `peerLink` (the link becomes taken by that request), or `bm_peer_reply` |
| `worker` | a Worker → a sibling Worker of the same Main (any repos, the same repo included) | the Main, `bm_link_workers` | the Workers, `bm_peer_reply` |

The `project` (ADR-028, between projects) and `mission` (Main to Main) routes are retired: no tool opens one, a stored live one is closed by paseo-bm at the first Paseo handle of a run (`peer-tools.ts` `createRetiredLinkSweep`, each side told once), and stored ones stay readable. Work for another mission goes through the owner (§4.1). The "a project cannot ask itself" rule applies to `ask-main`.

Link messages ([delivery line design](paseo-bm-delivery-line.md) §9.1):
- **Acts and references.** A link message carries an `act` (`ask`, `answer`, `agree`, `ack`, `close`, `supersede`) and `refs` to contract versions, records and decisions, each checked.
- **`ack` and `close` start no turn.** They are stored, shown in the receiver's state, and put at the head of its next delivery.
- **Waits.** An `ack` settles no wait. A `close` from the answering side settles one as a reply does.
- **State.** The Main's mission state (its `BM-STATE` brief included) shows each link's latest message, not its first ask.

## 3. The home and the Main

### 3.1 The home: the Mission-List project, a workspace per mission ([ADR-034](../adr/ADR-034-each-mission-has-its-own-workspace.md))

- **The root.** `ensureMissionsHome` creates `<data>/missions/Mission-List` (`0700`, a `README.md` saying what it is) and opens it with `paseo.workspaces.open({ cwd })`; Paseo names the project after the folder. Its workspace id is cached in `ui/missions-home.json`. The root workspace is the lobby: an unassigned Main the owner opens there by hand lives there.
- **A workspace per mission.** `ensureMissionWorkspace` makes `<Mission-List>/<missionId>` (a `README.md` naming the mission) and finds the workspace Paseo lists for that folder, else creates one with `workspaces.create({ source: { kind: "directory", path, projectId: <root's project> }, title: "<CODE> · <name>" })`. Its id is cached on the mission (`workspaceId`, also in the index). A rename retitles it (`paseo workspace rename`) with the Main. A host without `workspaces.create`, or a root without a project id, keeps the Main in the root (one log line).
- **Where Mains are created.** Every Main the plugin creates for a mission — the first, the successor of an outdated Main's handover, a replace or a fallback, an `Open Main` that finds none — is created in its mission's workspace; a replaced Main stays where it was, as a tab. At start, every open mission but a legacy one gets its workspace; a legacy one-repo mission gets one when the plugin first creates a Main for it.
- **The earlier shared home.** A cached home in another folder (`<data>/missions/home`, before ADR-034) is kept as `legacyWorkspaceId` in `ui/missions-home.json`: its workspace and Mains stay a Missions place until the owner archives it; nothing is moved or archived.
- **Missions places** (`missionsPlaceOf`): the root, the earlier home, a mission's workspace (by id or folder). `isMissionsHome` is true for any of them — a paseo-bm home, never a repo. A Main's turns are read in every place it worked (`mainPlacesOf`: its mission's workspace, the root, the earlier home, a legacy mission's repo); A-14 counts the `manager` records of every Missions place.

**Plugin homes are not projects.** `listedWorkspaces` stays raw (the creation hook's `workspaceOfFolder` needs the home to bind a Main created there). `isPluginHome(workspaceIdOrDirectory)` (the Missions home, and the home an older build made for the retired Orchestrator) is applied **in each project-view caller**: `bm_peers`, project resolution of links, the mission page's links, the overview counts (`workspaces.overview`), the stall watcher and the legacy migration (§3.6). A Main's own turns are traced under the home; those records are read by mission, never as a project.

### 3.2 Labels and title

- **Labels:** a Main carries `bm.role=manager`, `bm.missionId=<missionId>`, `bm.missionCode=<code>` and `bm.version`.
- **Title:** `"<code> <name>"`, prefixed by the role hook with `🟣 M · `; at most 200 characters, the name cut at a word end.
- **Keeping it.**
  - A rename of the mission sets the Main's title with `setAgentTitle` (`paseo-cli.ts`).
  - On a cleared conversation, `createTitleMarker` rebuilds the full title from `bm.missionId` → the mission, not only the marker.
- **Finding a Main.** `findMain(missionId)` lists live `bm-manager` agents labelled with that mission, the newest first, skipping `bm.replacedBy`.

### 3.3 Creating a mission and its Main

**From the Command Center or the Missions screen.** The Command Center's "New mission" opens the Missions screen's New mission form (ADR-034 decision 4). `missions.create { name?, code?, repos?, goal? }` behaves as follows:
- With a name and a code, it writes the mission (state `open`, `createdBy: owner`) and creates its Main in the mission's own workspace.
- Without them, it creates an **unassigned Main** in the root: a Main with no `bm.missionId`. Its brief asks the owner the name, code, goal and repositories, and records them with `bm_mission_start`; the mission's workspace is made then, and the Main keeps its conversation in the root until it is replaced (its successor starts in the mission's workspace).

**From Paseo's composer** — a `bm-manager` created by the owner:
- **In the root (or the earlier home):** the hook binding (base design §7.17.7) binds it, and it is an unassigned Main as above.
- **In a mission's workspace:** it is that mission's — the successor of a cleared conversation (the claim window), or its Main when the mission has no live Main; when a live Main exists, it is an extra chat the owner opened on purpose, left alone.
- **In a repo workspace:** it becomes a one-repo mission (§3.6).

A charter repo must be a listed, unarchived repo workspace (not a plugin home).

**Placement (checked live on a daemon).** A child created with `parent` and a repo's `cwd` but no `workspaceId` is placed by Paseo **in the parent's workspace, with the parent's folder as its cwd**; with an explicit `workspaceId` it is placed in that repo with the repo's folder and keeps the `paseo.parent-agent-id` label. So a Main's Workers are always created through `paseo.workspaces.ref(<workspaceId>).agents.create({ config, parent: <Main>, … })`, never `paseo.agents.create({ cwd, parent })` — the workspace being the mission's placement of the repo, made at its first Worker (delivery line design §3.3), or the repo itself for a mission still waiting for its checkpoint.

**A Main's reads.** From the home, Claude in its `default` mode stops on a permission prompt to read another repo's file; Claude in `bypassPermissions` and Codex read it. The Main's `bm_repo` (§4) is therefore its supported way to read its repos.

**Creating the Main** (`createMain(missionId)`):
- It is created through `createFromProfile` (never `ensureRolesFor` from a tool call) in the home, with the labels of §3.2, a binding `{ role: "manager", workspaceId: <home>, missionId }` and the brief of §3.5. `mainHistory` gains the entry.
- An unassigned Main gets `missionId` on its binding and labels when `bm_mission_start` settles (labels through `paseo agent update --label`, values matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`).
- **A cleared conversation is a replacement.** Clearing archives the agent and creates a new untitled one (`role-title.ts`), and archiving revokes the old binding. At `agent.archived` of a Main of an open mission the plugin notes the mission as **awaiting a successor** for 60 seconds; a `bm-manager` created in the home in that window, with no mission of its own, is claimed as the successor (§3.4) and titled from the mission; the claim does not depend on Paseo carrying labels across a clear.

### 3.4 Replacing a Main without losing work (REQ-188)

`mission.ensure { missionId, replace?: "outdated" | "owner" }`, the fallback switch, a cleared conversation (§3.3) and the handover of an outdated Main (`handOverMain`, delivery line design §19.12) replace a Main the same way.

**Resolve at delivery, not at write.** Everything addressed to "the Main" is resolved when it is delivered, from the mission (its `mainId`) or the registry's `managerId`, so nothing queued for an old Main is lost:

- `deliverRecord` resolves the target of every record **addressed to a Main** — `report`, `no-verdict` relayed upward, a Worker's `ask-main` — at each attempt and after a queue drop, as it already does for peer kinds (`usePeerTargets`); a record is "addressed to a Main" when its `to` is, or was, the `managerId` of its request.
- The notice queue's in-memory entries for the old Main are re-enqueued for the new one when the replacement completes (`noticeQueue.retarget(old, new)`).
- Stores that hold a Main's agent id gain the mission and resolve through it: peer links (`to.managerId` of an `ask-main` link), fallback incidents (`fallback-state.ts`), the notes the old Main has not read yet (moved to the successor, `retargetNote`, ADR-053 decision 7), and proposed answers and a proposed mission start (in memory, keyed by Main; dropped with a log line when their Main is replaced — the owner's words stay in the chat).

**The steps,** in this order:

1. Create the successor in the home with the brief of §3.5 and `bm.replaces=<old>`; set the mission's `mainId` (from here every resolution above finds the successor).
2. Reassign the open requests of the roster: registry `managerId` = new (`registry.reassignManager(workspaceId, requestId, managerId)`).
3. Re-point bound Workers: binding `parentId` = new (`bindings.reparent(agentId, parentId)`); no Worker is told.
4. Re-label the Workers' `paseo.parent-agent-id` (`paseo agent update --label`) when the label can be written; every `parentOf` reader of a Worker of a mission (`traces.ts`, `request-registry.ts`, `no-verdict.ts`, `interruption-watch.ts`, `chat-peers.ts`, `unbound-relay.ts`) reads the registry's `managerId` first and the label only for a request without a mission.
5. Mark the old Main `bm.replacedBy=<new>`; `mainHistory` and the journal record the replacement.

`managersRequest` accepts the mission's current Main for every request of the mission's roster. The field failures — "no longer a live manager", "request belongs to another Manager" — cannot recur because nothing is addressed to a Main's id at delivery time.

### 3.5 The Main's brief and Runtime facts

- **First prompt** (`mainBriefOf`, `missions-home.ts`): `BM-BRIEF manager requestId: none mission: <code>`, the mission's name, id, goal and charter state, the repos with their folders, then the rendering of the mission state (`renderMissionState`, mission runtime design §2.2: in flight, the lines, contracts, what waits on the owner, what is the Main's to decide, links, the owner's recent exchange, the journal); "Read the whole mission with bm_mission." only when the state cannot be read. An unassigned Main starts with `UNASSIGNED_MAIN_BRIEF` (`mission: none`).
- **Runtime facts:** a `Mission:` line, then one line for the mission's switch (`MAIN_ANSWERS_LINES`, `role-instructions.ts`): which Workers' questions are the Main's, always with an option without effects.
- **No owner precedents:** retired (ADR-053 decision 3). The owner's standing decisions reach the Main through `bm_memory` and the briefs it gives Workers (§2.5, §7).

### 3.6 Legacy one-repo missions (REQ-192)

At plugin start and at `manager.ensure { workspaceId }`, for a repo workspace with no open mission whose scope holds it:

- **The newest bound, live, non-replaced Manager** of that workspace becomes a mission's Main: `createdBy: legacy`, `legacyWorkspaceId` and `repos` = that workspace, `name` = the workspace folder's name, `code` = its first letters in upper case, made unique with a digit, `charter.goal` = "" (the Main asks the owner when it needs it). It is labelled with the mission and keeps its binding (`missionId` added); its open requests (registry `managerId` = it) join the roster. It stays in the repo workspace.
- **Every other live Manager** of that workspace (an unbound one, or older ones) is flagged `outdated-agent` with the remedy "open the mission's Main".
- **No Manager:** `manager.ensure` creates a one-repo mission and its Main **in the home**.

`manager.ensure { workspaceId }` — behind the Command Center's "Open Beads Manager", `/bm-worker-new` and the Inbox's replace action — opens the Main of the newest open mission whose scope holds that workspace, else creates the one-repo mission as above.

A `bm-manager` the owner opens from the composer **in a repo workspace**: when the workspace's mission has a live Main, it is an ordinary extra agent flagged outdated (the owner opened the wrong door); when it has none, it becomes that mission's Main (§3.4); when there is no mission, it becomes a one-repo mission as above.

A Worker whose request has no mission has no links: `bm_ask_project` refuses it (ADR-053 decision 5), and no Manager of another project is asked or opened.

## 4. The Main's tools

The Main's tools are bound Manager tools (`BM_TOOL_NAMES.manager`, seventeen). Rows marked † exist only for a Main of a mission. A call to a retired tool — `bm_ask_mission`, `bm_split_mission` and the Orchestrator's — is refused with what to do instead (`agent-tools.ts` `RETIRED_TOOLS`).

| Tool | Input | Does | Refusals |
|---|---|---|---|
| † `bm_mission` | — | Reads the caller's mission: charter, plan (with `planNote` when a stored plan is not all numbered lines: it may be stale, ADR-045 decision 8), contracts, roster with each active request's repo, Worker, phase, newest report and open questions, each settled one as a line (the newest 20), the open `m:` cards, the mission's switch (`answers`), the newest 20 journal lines; `requestId` and `journal` ask for more (delivery line design §18.3) | not a Main of a mission |
| † `bm_mission_start` | `name`, `code`, `goal`, `repos` (workspace ids or folders) | An unassigned Main's first act: records a **proposed** mission (keyed by the Main and its turn's start mark); at the turn's end it settles only if the turn holds the owner's own message (as `bm_answers`). Creates the mission, labels and binds the Main | already in a mission; code taken; a repo unknown or a plugin home |
| † `bm_mission_update` | any of `name`, `code`, `goal`, `nonGoals`, `doneCriteria` (add, edit text, set status), `budget`, `plan` (1 to 30 one-line steps of at most 200 characters, stored as `1. …` lines; a fact goes to `bm_memory` or a contract, ADR-045 decision 8; refused while a line is live), `steps` (an ordered list the owner approves once on one card, ADR-045 decision 1, delivery line design §19.6), `contracts` (add, new version), `repos` (add or remove), `confirmCharter`, `close`, `transfer` (requests to another mission, its own card; mission runtime design §5) | **Free for the Main:** `plan`, `contracts`, criterion **status** with evidence, new criteria. **On the owner's card:** everything else — `name`, `code`, `goal`, `nonGoals`, `budget`, `confirmCharter`, `close`, adding or removing a repo, editing or dropping a criterion — opens an `m:` decision (§4.1) whose options are "apply" and "keep as is", the change attached as a prepared change; the plugin applies it on the owner's tap. Each applied change adds a journal line | code taken; a repo unknown, archived or a plugin home; `close` while a Worker of the mission runs |
| `bm_create_worker` | + `project` (required when the mission has more than one repo) | `project` must be in the charter's `repos`. The Worker's `cwd` is that repo's directory; its binding `{ role: "worker", workspaceId: <repo>, requestId, parentId: <Main>, missionId }`; the request is registered **in that repo** with `managerId` and `missionId`; the roster gains it; the creation project (child mode) is that repo's. The brief adds `mission: <code> <name>`, the request's place in the plan (`planStep`), the repo's memory (§7), and the mission's contracts touching the repo. From the cut-over the Worker works in the mission's placement of the repo (delivery line design §3.3). Staffing is always the Main's, inside the line's rules (next row; ADR-053 decision 3) | `project` outside the scope, archived or a plugin home; the other refusals of base design §7.15 |
| `bm_create_worker` (the line) | + `after` (`req-…` or `hold-…`), `next`, `parallel` | One sequential request at a time across the mission's repos (delivery line design §19.6): while one runs, `next` holds new work, `after` holds work that needs a result, `parallel` opens a lane on the owner's quoted word. `line.supervised` off refuses nothing for the slot | a word the owner did not type; none of the three beside a running request |
| † `bm_hold_cancel` | `holdId`, `why` | Cancels a held request (or a started step paseo-bm said has stopped): its Worker is not created, a started step's Worker is left alone; a journal line (delivery line design §19) | — |
| † `bm_hold_release` | `holdId`, `why` | On the owner's word: a `waiting-stopped` entry starts past its stop; the budget cap holds (delivery line design §19.6) | a started step; any other state |
| `bm_tell_worker` | base design §7.15 | The request is found through the request index; the caller must be the request's `managerId` (the mission's current Main) | — |
| † `bm_link_workers` | `requestIds` (exactly 2, both of the caller's mission, live Workers), `topic` (≤ 2,000) | Opens a `worker` link, `taken` at once, from the first request's Worker to the second's; delivers to each a `peer-message` from the Main: "Your Main linked you with <other Worker> (<repo>, request <id>) about: <topic>. Talk on link <id> with bm_peer_reply." Adds a journal line | not two live requests of the caller's mission; a link between them already live (its id returned) |
| † `bm_answer_worker` | `requestId`, `answers` (1–5 `{ qn, option, why ≤ 300 }`) | Answers open `q:` decisions of its Workers whose decider is the Main by the mission's switch (§8), recorded `by: "main"`, `via: "main"`, delivered to the Worker as the Main's answer, never the owner's. The answer grants nothing, so it may choose only an option without effect | a question someone else decides (`ownerOnly`, the switch, every option with an effect); an option that declares an effect or carries a prepared change; a settled question (its answer named); not a question of the request; not a request of the caller's mission |
| † `bm_repo` (Main) | `workspaceId`, `action`: status, the diff stat, the last 20 commits, `show` a file, or `read { path, from?, lines? }` for a window of a file (`REPO_READ_LINES` 400 by default, at most 2,000) | Read-only git and file reads **limited to the charter's repos**, each read in the mission's placement of the repo (its own branch, delivery line design §3.1), so a Main whose working folder is the home can read the PRDs and code it plans from under any provider sandbox | a repo outside the charter; a path outside the repo; a secret-shaped path (the plugin's credential guard) |
| † `bm_memory` | `project`, `op`: `read` (`query?`) / `add` (`kind`, `text`, `source`) / `remove` (`id`, `why`) | Reads or curates the repo's memory (§2.5) | `project` outside the charter's repos |
| `bm_answers`, `bm_decisions` | base design §7.15; autonomy design §A.9 | `bm_decisions` lists the open questions of every request of the mission. `bm_answers` (the owner's answer given in the Main's chat) refuses an `ownerOnly` question: only the card, or the owner's own words in the Worker's chat, answer it | — |
| `bm_peers` | base design §7.17 | Also lists the other open missions (by the code `bm_owner_question` `otherMission` takes) and the caller mission's links | — |
| `bm_peer_reply` | base design §7.17 | As for any agent. A Main has no `bm_ask_project` (the Worker's only; a Main calling it gets "Unknown tool"): it gives the work a Worker in a mission repo, or asks the owner for another mission's work (`bm_owner_question` `otherMission`) | — |
| † `bm_answer_fallback` | `decisionId` (`f:`), `option`, `why` | Resolves an open provider fallback of its mission's request, which `deciderOf` gives the Main (§8; ADR-040; mission runtime design §4.5.1); the plugin runs the switch or wait | another mission; not the Main's; `ownerOnly`; settled; an unavailable option or one with an effect |
| † `bm_owner_question` | `question`, `options` (2–5, one recommended), `class`, `subject?`, `ownerOnly?`, `answered?`, `about?`; or `question` with `otherMission { mission, repo? }` | Asks the owner as an `m:` decision on the mission (§4.1); `answered` records the owner's answer typed in the Main's chat, settled at the turn's end (mission runtime design §4.6). With `otherMission` it opens the card for another mission's work (§4.1): the ask quoted whole, and three options paseo-bm carries out | an ask too long to show whole; an unknown or closed mission, or the caller's own; a repo of the caller's mission; the same ask already on an open card |

### 4.1 Mission decisions (`m:`)

A mission change that needs the owner (`bm_mission_update`), a transfer of requests, the Main's own questions to the owner (`bm_owner_question`), the integration cards (push and merge request, local merge; delivery line design §4.3) and the card for another mission's work are stored decisions with the id `m:<missionId>:<n>`, in `<data>/missions/<missionId>.decisions.json` (the decision schema reused; the per-workspace store is untouched). Their options carry prepared actions (`shared/mission-change.ts`: `mission-change`, `mission-transfer`, `mission-ask`; `integration.grant`, `integration.local-merge`), kept out of `PREPARED_CHANGE_KINDS` and applied by the plugin on the owner's tap, never by any agent. They appear in the Inbox with the mission's code; `bm_decisions` lists them for the Main. Only the owner answers an `m:` decision (§8 rule 1): on the card, or in the Main's chat for its own question (`bm_owner_question` `answered`).

**Another mission's work** (ADR-053 decision 5; `otherMissionCardOf`, `mission-tools.ts`): the card names both missions and the repo and quotes the ask whole. Its options are **send** (`mission-ask`: delivered to that mission's Main as the owner's request, refused if that mission is closed or has no Main), **add** (`mission-change` adding the repo to this mission) and **not now**.

Open `m:` cards carrying a `mission-split`, `mission-merge` or `arbitration` (§9.6, retired) were withdrawn at the upgrade, and answering one that is still open is refused (`retired-orchestrator.ts`).

## 5. The Worker's side

- **Asking another repo** (`bm_ask_project`) from a Worker whose request has a `missionId` opens an `ask-main` link to **its own Main** and delivers `BM-DELIVERY peer` to it:
  - `kind: ask-main`, the target repo, the ask quoted;
  - "Your Worker <id> (<repo>, request <id>) needs work or a fact in <target>. Link it with the Worker already on that work (bm_link_workers), or give it a Worker there (bm_create_worker project: <target>, peerLink: <link>), or answer it with bm_peer_reply."
  
  A Worker whose request has no mission is refused. A target outside the charter needs the owner: the Main asks to add the repo (`bm_mission_update` `repos`, an `m:` card) or for another mission's work (§4.1). The asker's `waitingOnPeers`, the reply delivery, `forPeer` and the ceiling work as in base design §7.17.
- **`bm_create_worker` with an `ask-main` `peerLink`** takes the link for the new request (`to.requestId`, `to.workerId`). **`bm_link_workers` with a live `ask-main` link** of one of the two requests turns it into a `worker` link taken by the other request.
- **Talking on a link:** `bm_peer_reply` (base design §7.17). The answerer of a `worker` or `ask-main` link is the live Worker of `to.requestId`.
- **Questions:** `bm_questions` gains `ownerOnly?: boolean` per question — a fact only the owner knows (a login, an account or user id, a port of the owner's machine, a personal choice). It is stored on the decision (`ownerOnly: true`, an additive field). `bm_answer_worker`, a Main's `bm_answers` proposal and a Main-written `BM-ANSWERS` refuse such a question; only the owner's card, or the owner's own words in the Worker's chat, answer it. **The guard:** the open path also marks a question `ownerOnly` when an option asserts something about the owner, in English or Vietnamese ("I have", "I've", "the owner has", "I am logged in", "tôi đã", "tôi có", "tôi đang", "đã điền", "đã đăng nhập", "của tôi"), logged when it fires.
- **Memory:** `bm_memory` `read` and `add` (kind `fact`, `convention` or `contract`) for the Worker's own repo.
- Reports, reviews and questions are unchanged; their records live in the Worker's repo.

## 6. Main-side lookups that change

Each row is a place that finds a request's Main or repo through the request index or the mission, never as "the Manager of a workspace". The rows of removed modules (the event bus, `command-send.ts`, the Orchestrator's tool context and state, `action-boundary.ts`, the handoff runner) are gone with them (ADR-053).

| Where | How it finds the request's repo or Main |
|---|---|
| `deliver-tools.ts` `managersRequest`, `bm_tell_worker`, `bm_answers` | Read the registry of `requestIndexOf(requestId).workspaceId`; the ownership rule `managerId === caller` stays |
| `decision-materialiser.ts` on a Main's turn (`context.workspaceId`), `workerOfRequest`, `proposed-answers.ts` | Each block's repo from the request index; proposed answers keyed by Main **and** workspace |
| `collector.ts` (a turn's outbox records under the agent's own workspace) | A Main's records are read from the outboxes of the workspaces its turn wrote to (the request index of each record's `requestId`) |
| `traces.ts` `managerAgentId` (from Manager records in the same trace file) | From the registry's `managerId` |
| `stall-watcher.ts` (skips traces without `managerAgentId`) | As above, so requests of a cross-repo Main are watched |
| `fallback-manager.ts` (tells the old Manager's workspace's Workers) | §3.4 |
| `compaction.ts` Manager brief | Reads the mission (§3.5) |
| `manager.ts` `listWorkspaceAgents`, `client/agent-tree.ts`, `client/chat-card-parties.ts` | A Worker's Main is shown as its parent although it lives in the home |
| `peer-tools.ts` `peerTargetOf` (the outbox resolves a peer record's target at each attempt) | `ask-main` and `worker` links route by mission: the live Worker that took the link, else the mission's current Main; a retired `project` or `mission` link reaches no one (§2.6) |
| `outdated-agents.ts` remedy | `mission.ensure { missionId, replace: "outdated" }` |
| `role-instructions.ts` child mode from the creator's project | From the target repo at `bm_create_worker` |
| `decision-materialiser.ts` `settleBlock`, `expireFinished`, `reverseReopened` on a Main's turn | The block's repo from the request index |
| `deliver-tools.ts` `bm_tell_worker` (stores in the caller's outbox) | Stores the `message` record in **the request's repo** outbox, so the registry cap's `outboxKeeps` and the repo's views see it |
| `collector.ts` (outbox records only for Worker and Reviewer turns) | A Main's turn also gains its records, read from the repo outboxes of its turn's requests |
| `review-budget.ts`, `request-trace.ts`, `compaction.ts` (the request's Manager by workspace) | The registry's `managerId` and the request index |
| `create-worker.ts` `openLinkOf`, `folderOfAgent` | The link's mission and target repo; the folder of the target repo |
| `unbound-relay.ts`, `no-verdict.ts`, `fallback-state.ts` (parent and workspace) | The registry's `managerId`; the request's repo |

## 7. Project memory in briefs

- **Into a Worker's brief:** `bm_create_worker` adds `Project memory (<repo>):` — live entries within a 6,000-character budget, the mission's own first, ranked by the words they share with the request, each one line with its source, then one line for the rest (`BRIEF_MEMORY_CHARS`; [ADR-037](../adr/ADR-037-agents-are-given-a-bounded-context.md), delivery line design §18.2). A continuation's brief carries the same.
- **For the Main:** `bm_memory read` gives an index of the live entries; a query or an id gives entries in full (delivery line design §18.3).

## 8. Who answers: one rule, one switch per mission (REQ-189)

Who decides a decision is one pure function, `deciderOf` (`shared/authority.ts`, mission runtime design §4.1; ADR-053 decision 3), which `bm_answer_worker`, `bm_answer_fallback`, the stall watcher, the mission state and the owner's views ask. The first rule that holds:

1. **Always the owner's:** an `ownerOnly` question; an `m:` card (§4.1: a mission change, the Main's own question, an integration card for a push or a merge request, another mission's work); an `o:`, `r:` or `h:` decision (`r:` is the owner's correction of an answer; the others only an older build opened); an option carrying a prepared change.
2. **A fallback incident (`f:`)** of a mission's request → its Main (`bm_answer_fallback`, ADR-040); outside a mission → the owner.
3. **A Worker's question (`q:`)** of a mission's request whose class the mission's switch (§2.4) gives the Main → the Main (`bm_answer_worker`), when one of its options settles it without effect; a question whose every option carries an effect is the owner's (`mission-effects`).
4. **Anything else**, a question outside a mission included → the owner.

The switch's positions (`mission.answer-switch`; `mainAnswersClass`): `owner` — the owner answers all; `technical` (the default) — the Main answers scope inside the mission's goal, preference and reversible-technical; `effects` — also security, data, release, cost, dependency and environment.

- **Effects stay the owner's:** the Main's answer grants nothing (`answerDecision` keeps no grant for `by: main`), so it may choose only an option without effect; an effect is left to the owner's answer, a push or a merge request to the integration card (delivery line design §4.3).
- **The owner may answer first:** a decider other than the owner never hides the owner's card, and the owner corrects a Main's answer from "Decided for you" (`r:`, §19).
- **The Main is told** at once of each question that is its own (`tellMainOfQuestions`, mission runtime design §4.4) and reads them with `bm_decisions`. One it leaves unanswered while its request is idle is a stall: the stall watcher tells the Main, then alerts the owner (§9).
- **What the switch does not govern:** staffing is always the Main's, inside the line's rules (§4); approved steps start in turn (delivery line design §19), and a next planned step outside them is new work the Main starts unasked; adding a repository stays the owner's `m:` card.

*Retired by [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) decision 3 (2026-12-03):* the repo level (ADR-025's per-project cells, shadow and challenger), the mission level's own classes (`proceed`, `staffing`, `scope-repo`, `split`) and precedents. The text as built is at the `v0.9.0` tag.

## 9. The governor (Phase 2)

*Retired by [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) decision 1 (2026-12-03):* the governor — its figures, ladder, commands, pools, arbitration, splits and wakes — and the Orchestrator that ran it. The Main is the only coordinator. Stuck work is now the stall watcher's three steps (`stall-watcher.ts`, ADR-053 decision 2): one `BM-SIGNAL stalled` prompt to the Worker after 5 idle minutes without a report, one notice to the mission's Main 15 minutes later, then a `request-stalled` Inbox alert 30 minutes after that, cleared when work moves; a Worker waiting on a Paseo permission raises `permission-waiting` at once. The minute pass's line jobs are the lane pass (`line-pass.ts`: lane merge retries, line refresh, overlap checks; delivery line design §4.9, §19.2, §19.3), run from the stall watcher's pass. The text as built is at the `v0.9.0` tag.

### 9.1 What stays and what goes

*Retired:* the Orchestrator and all its tools. A call to one is refused with what to do instead (`agent-tools.ts` `RETIRED_TOOLS`); open `o:` decisions were withdrawn at the upgrade, answering one is refused, and an answer to one never granted anything (`answerDecision`). Live Orchestrators are retitled, relabelled retired and archived when idle (`retired-orchestrator.ts`).

### 9.2 Figures, computed in code (`governor-figures.ts`)

*Retired:* the figures and their `governor.*` bounds (`RETIRED_GOVERNOR_KEYS`; the stored `governor` section is carried through for a rollback to 0.9.0). The line's own facts — uncommitted work, ahead and behind, CI — stay on the mission page and in the mission state (delivery line design §4.9).

### 9.3 The ladder (`orchestrator/governor.json`)

*Retired:* the ladder (record, nudge, re-plan, escalate or stop) and its file, which nothing reads or writes. A stalled request goes through the stall watcher's steps instead (§9).

### 9.4 Commands to a Main

*Retired:* `bm_govern` and every `BM-COMMAND` to a Main. The plugin's notices to a Main are its channel's deliveries and notes (mission runtime design §6.2; ADR-053 decision 7) and `BM-SIGNAL` (`stalled`, `overlap`, `replaced`).

### 9.5 Compaction and handoff in code

A Main's compaction runs in code at a recorded turn whose context crosses the Main's thresholds (`compaction.ts`, `mainCrossingOf`; mission runtime design §3.2, §3.3); it wakes no other agent. *Retired by ADR-053 decision 6:* Worker compaction and every handoff for size — a Worker's session stays small by rollover alone (delivery line design §2.6). `handOverMain` now serves only an outdated Main (delivery line design §19.12).

### 9.6 Arbitration and splits

*Retired:* conflicts between missions, arbitration, splits and merges (`bm_create_main`, `bm_split_mission`). Each mission writes its own branch in its own worktree (delivery line design §3); requests move to another open mission only on the owner's transfer card (mission runtime design §5), and another mission's work goes through the owner (§4.1). A mission's stored `parentMissionId`, `splitReason` and `split-suggested` lines are history.

### 9.7 Wakes

*Retired:* the event bus and every governor wake (`mission.signal`, `mission.conflict`, `mission.scope`, `mission.review`, `mission.split`, `worker.signal danger`). The Main wakes only for what it acts on; `received` and `beads-done` reports are notes read at its next wake (`main-notes.ts`, ADR-053 decision 7).

## 10. The Missions screen (Phase 3)

The owner approved the mockup on 2026-10-10 ([`mockups/missions-screen.html`](mockups/missions-screen.html), artboards A–F); it is the contract ([ui-must-match-mockup]). Colours are theme tokens (`surface0/1/2`, `border`, `foreground`, `foregroundMuted`, `accent`, `accentForeground`, `statusSuccess/Warning/Danger`), radius 2, the shared pieces of `plugin/client` (`TextTabs`, `Segmented`, `Button`, `Chip`, `CardFrame`, `KindBar`, `ConfirmBlock`, `StageBarRow`, `ToneText`).

### 10.1 Placement and navigation

- **A section** `missions` of the surface, between Inbox and Settings (`SURFACE_SECTIONS`; the surface's three screens are Inbox, Missions and Settings, ADR-053 decision 8): label "Missions", its own branch in the launcher's router.
- **One screen, four views:** the list (A, C), a mission's page (B, D), New mission (E) and Project memory (F). The page replaces the list; "Missions ›" goes back. On a phone the page's chips (Contracts, Journal, Plan, Project memory) open each part in place, and "⋯" holds Rename and Close mission.
- **The phone's tabs:** three equal tabs, Inbox, Missions and Settings (Tools & skills is a section of Settings), where the mockup's phone artboards show four (a departure; the others are in §18).
- **Project memory** (F) opens from a mission's page: each repository of the charter card, and the phone's "Project memory" chip. The Projects screen that also opened it is retired (ADR-053 decision 8).
- **Polling:** the list and the page every 10 s while shown (`WORK_POLL_MS`); the page's beads at most once a minute (`MISSION_WORK_POLL_MS`).
- **A workspace's mission:** the Command Center's "Open Beads mission" opens the page of the workspace's mission; the Beads header button and the Beads composer pill open it on its Beads and Requests cards; a workspace's Beads tab draws the same two cards (`MissionBeadsPanel`).

### 10.2 What each element shows

| Element (artboard) | Source |
|---|---|
| Card bar, code, name (A, C) | the mission; open cards carry the accent bar, closed ones are dimmed (opacity 0.7) without it |
| Main state chip | the current Main's Paseo status: `idle` (success square) "Main idle", `running` (accent) "Main working", error (danger) "Main stopped", none (muted) "No Main" |
| "Main answers technical" | the mission's switch, in the short words of §10.3 |
| Repository chips, "3 live Workers · 7 requests" | `charter.repos` by project name; the roster's live Workers (`liveWorkersOf`) and its requests |
| Progress and "Done criteria 5 of 11" | met criteria of those not dropped |
| "2 questions for you" | open decisions the owner answers for the mission: `q:` of its requests in the owner's Inbox and its `m:` cards |
| "No questions" | none open |
| Closed card | "closed <date> · <repos>" |
| Stats (B, D) | done criteria; live Workers with "budget N" when the charter has one; questions for you (warning tone above 0) |
| Charter card | "Charter · confirmed <date>" (or "not confirmed"); goal; repositories, each opening its project memory, with "+ Add" (open missions); non-goals as "Not in this mission"; the first 4 done criteria with a box (met: success fill; dropped: muted, "— dropped"; open: empty) and "+ N more" that shows the rest |
| "Who answers Workers' questions" card | the switch's three cells and the chosen position's sentence (§10.3); `effects` waits for an in-place confirmation; a change goes through `mission.answer-switch` |
| Requests card | one row per roster request, newest first (8, then "+ N more"): repository, `req-…<last 7>` and its topic (the request's title), Worker (the id's first 7; opens it), phase (`working` accent, `finished` success, `stopped` muted, `blocked` warning, with "· Qn for you" when an owner question of it is open), tier (from the request registry, "—" before a report sized it) and when it started |
| Beads card | per repository: "open · in progress · closed" and the ready beads, most urgent first (5, then "+ N more ready"), from `beads.list` of the repo's lane-1 placement, else of the repo's own workspace (`beadsSourcesOf`) |
| Contracts | id and title; "provider → consumers"; "v<version> · <time>" |
| Journal | the newest lines, "HH:MM <text>" (desktop 5, phone sub-view 20) |
| Plan | the plan text, "updated <time> by the Main · read-only" |
| The line (In flight, Waiting) | `mission.get.line { n, of, title, state, requestId, why }` (`mission-page-lanes.ts`; ADR-045 decision 5): one row "Step 2 of 4 · title · repo", what runs and where it is blocked; a started step that stopped still reads as started; a held step in Waiting shows `step` |
| New mission (E; its Projects part is [mission-projects.html](mockups/mission-projects.html) artboards L and M) | Name (≤ 80), Short code (`MISSION_CODE_PATTERN`), Goal; **Projects** — one row per Paseo project (not per workspace), named as Paseo's sidebar names it (`projectCustomName` or `projectDisplayName`), its folder shortened underneath, a checkbox, "N chosen", "Find a project…" past 6 projects (phone: 4 rows then "+ N more"). The value is the project's root workspace (its main checkout), opened by the form when none is open; paseo-bm's homes, mission placements and worktree-only projects are left out. Who answers Workers' questions: the switch's cells with their sentence, `technical` by default, `effects` confirmed in place; "Cancel", "Create and open Main" |
| Project memory (F) | "Memory · <repo>", "<n> entries"; a row per entry: kind chip, text, source ("owner, Q2 · <date>", "Worker <id 7>", "Main <id 7>") |

### 10.3 Words

- **The switch's cells** (`ANSWER_SWITCH_LABELS`): `owner` "You", `technical` "Main: technical", `effects` "Main: technical + effects".
- **The list card's short words** (`ANSWER_SWITCH_SHORT`): "You answer all", "Main answers technical", "Main answers technical + effects".
- **The sentences** (`ANSWER_SWITCH_SENTENCES`): `owner` "You answer every Worker question."; `technical` "The Main answers scope inside the goal, preference and reversible-technical questions, with a choice that has no effect; you answer the rest."; `effects` "The Main also answers security, data, release, cost, dependency and environment questions, only with a choice that has no effect. Choices with effects stay yours." The `effects` confirmation is `answersConfirmDialog`.
- *Retired with ADR-053:* the mission level's class words, its level sentences and the governor's figure sentences.

### 10.4 RPCs (`shared/contracts/missions.ts`, `server/missions-rpc.ts`)

- `missions.list {}` → `{ missions: MissionSummary[] }`, open first (newest first), then closed (newest closed first).
- `mission.get { missionId }` → `{ summary, charter, rows, contracts, journal, plan }` (the switch `answers`, and the stored level and cells as 0.9.0 reads them, are in `summary`; each row carries its tier), plus, optional for an older server, `inFlight` and `mainHistory` (mission runtime design §2, §7), `waiting` (delivery line design §19.8) and `line` (ADR-045 decision 5); unknown → `E_MISSION_INVALID`.
- `mission.change { missionId, name?, code?, addRepos?, close? }` — the owner's own change from the screen, applied at once with the `m:` card's path: refusals as `missionChangeRefusalsOf` (a taken code, a repo that is no listed project, closing while a Worker of the mission runs, a closed mission), `applyMissionChange`, a `charter` journal line by `owner`, the Main told (`tellMain`), retitled and relabelled after a name or code change. Refusal → `E_MISSION_INVALID` with the reasons.
- `mission.answer-switch { missionId, answers, confirmed? }` — the owner sets the switch (§2.4); `effects` needs `confirmed: true`; written only when it changes, with a journal line. An unknown or closed mission, or `effects` unconfirmed → `E_MISSION_INVALID`.
- `memory.list { workspaceId }` → `{ workspaceId, name, total, entries }`, newest first, at most 300.
- `beads.list { workspaceId }` per repository, for the Beads card.
- New mission uses `missions.create`, then `mission.answer-switch` when the chosen position is not `technical` (`effects` after the in-place confirmation), then opens the Main (`navigation.openAgent`; without it, a notice).
- `mission.integration.revoke` and `mission.integration.ask` (`what: push | local-merge`) are the owner's integration grant actions of the page (delivery line design §4.3).
- Of the screen's handlers, every one only reads except `mission.change`, `mission.answer-switch` and the integration actions; none creates or messages an agent but through `tellMain`.

### 10.5 Tests and the check

- `test/missions-rpc.test.ts`: each RPC's output from fixture stores, `mission.change` refusals and effects (journal, outbox message, no change on refusal).
- `test/plugin-missions-model.test.ts`: every element of §10.2 from fixture summaries, the words of §10.3, the form's validation; hook-free renders of the list card, the page parts, the form and the memory table (`renderTree`).
- **The visual check:** the screen in the preview harness (Vite and react-native-web with the real RPC handlers over a fixture data folder and a fake Paseo, outside the repository) at 1040 px and 390 px, each artboard compared element by element; the record is [the screen's acceptance](../operations/paseo-bm-missions-screen-acceptance-20261010.md).

## 11. Role files

- **`manager.md` is the Main's file** (at most 100 lines). Its five limits: it changes nothing; the owner decides the work; never say more than you can see; agents belong to the owner; secrets. The steps cover:
  - keep the mission (charter, plan of steps, criteria, contracts) with `bm_mission` and `bm_mission_update`, and answer "what is left" from the open done criteria;
  - give new work to a new Worker in the right repo (`bm_create_worker project`), holding it (`next`, `after`) while a request runs and opening a lane only on the owner's quoted word (`parallel`; delivery line design §19); staffing is always the Main's, whatever the switch;
  - turn a larger ask into ordered `steps` the owner approves on one card, which paseo-bm starts in turn; a next planned step outside them is new work, started unasked;
  - compare a Medium or Large `received`, which arrives as a note with its next wake, with the owner's goals then, and ask the owner once when it goes against one;
  - link Workers that must agree (`bm_link_workers`) and record the agreed contract;
  - answer the Workers' questions the switch gives it (`bm_answer_worker`), never an `ownerOnly` one, ask the owner with `bm_owner_question`, and resolve an assigned fallback with `bm_answer_fallback`;
  - ask for another mission's work only through the owner (`bm_owner_question` `otherMission`).
- The plugin no longer sends a Main `BM-COMMAND` or `BM-HANDOFF`; its stall notice is `BM-SIGNAL stalled` (§9).
- **`worker.md`:** asking another repo goes to its Main (`bm_ask_project`); `bm_memory` for facts it learns. `ownerOnly` on a question is a `bm_questions` field, described there ([ADR-052](../adr/ADR-052-lean-roles-limits-and-goals-in-prompts-procedure-in-tools.md)).
- *Retired:* `orchestrator.md`, the governor's file, deleted with the Orchestrator (ADR-053 decision 1).

## 12. Tests and acceptance

- **Unit tests per store and tool.** In particular:
  - the request index;
  - machine-wide request id uniqueness;
  - `bm_create_worker` across repos (binding, registry, creation project);
  - the replacement drill of §3.4 (requests, bindings, pending outbox, commands);
  - the owner-word settlement of mission changes;
  - `ownerOnly` refusals on every path;
  - legacy migration;
  - every row of §6;
  - the switch: its reading from every stored level and cell, its writing, and `deciderOf` for every class and position.
- The replacement drill includes an unbound Worker, a notice already queued, a pending outbox report and a cleared conversation.
- List-pinning tests cover delivery kinds, `ANSWER_BY`, `ANSWER_VIA`, `PREDICTORS`, prepared-change kinds, tool lists, retired tools, alert kinds, `CLEANUP_DELETES`.
- **Acceptance** on an isolated daemon, recorded in `docs/operations/`: [the missions run](../operations/paseo-bm-missions-acceptance-20261009.md) (two scratch repos, one mission `AIX`, a goal needing a backend API; M-22 → M-25, and M-27 through a replacement drill — `mission.ensure replace: owner` while a Worker waits on a link) and, as history, [the governor run](../archive/operations/paseo-bm-missions-governor-acceptance-20261009.md) (a scripted sprawl and drift with lowered thresholds, a two-mission conflict and a split; M-26; the governor is retired). Both predate placements (delivery line design §3).

## 13. Compatibility

- **New stores** (`missions/`, `memory/`) are ignored by an older build.
- **New fields** on existing records — the registry's and the binding's `missionId`, the link's `kind` and `missionId`, the decision's `ownerOnly`, the answer values `main` — are **dropped** by an older build at its next write of that record (its schemas strip unknown keys). The roster and the mission files are the source of truth (§2.3); a decision whose `ownerOnly` was dropped is guarded again by the open-path guard only when re-opened. Moving back to an older build is supported for running work, not for missions' guarantees.
- **The request id format** is unchanged; uniqueness is machine-wide (historical ids may repeat across workspaces).
- **A Worker whose request has no mission** has no links (ADR-053 decision 5).
- **Agents on older instructions:** an outdated Main is flagged and handed over when idle (delivery line design §19.12).
- **Rollback to 0.9.0** reads the mission's switch as its mission level (§2.4) and the retired links as closed; it cannot read an other-mission card's `mission-ask` (simplification plan §4 item 7).

## 15. Phases

Delivered in four phases (ADR-030 first, then §2–§8, §9, §10 and §20); what each built is folded into the sections above and §16–§20, and the plan is in git. ADR-053 retired §9, §17 and §20 and reshaped §2.4, §8 and §10 (2026-12-03).

## 16. As built — Phase 1 (2026-10-09)

The modules behind §2–§8 ([acceptance record](../operations/paseo-bm-missions-acceptance-20261009.md)):

- **Stores (§2).** `mission-store.ts` (`createMissionStore`: `get`, `list`, `byCode` — the mission closed last for a code no open mission holds —, `openByMain`, `codeTakenBy`, `create`, `update`, `setMain`, `appendJournal` and a tail-reading `journal(missionId, limit, kind?)`; `boundedMission` bounds every field, among them contract title 200, source 300 and `splitReason` 500; `journalQuietly` for a journal line that follows a state write: one log line when it cannot be written, and the caller still tells the Main). `mission-decisions.ts` (`m:<missionId>:<n>`, n 1–999,999, `{ version: 1, entries }`, asked by role `plugin` with the Main's id). `mission-roster.ts` (`requestIndexOf`, cached by file stats; `missionManagerOf`). `mission-autonomy-store.ts` (the switch, §2.4). `memory-store.ts` (`mem-<10 hex>`). The shared id and code patterns are in `shared/mission-change.ts`.
- **The home and the Main (§3).** `missions-home.ts` (`ensureMissionsHome`, `ensureMissionWorkspace`, `missionsPlaceOf`, `isMissionsHome`, `mainPlacesOf`, `mainBriefOf`, `SUCCESSOR_WINDOW_MS` 60 s); `plugin-homes.ts` (`isPluginHome`, `isPluginHomeIn`: the Orchestrator home is recognised by its folder and the trace store's last known folder). Titles in `role-title.ts`: `mainTitleOf` (≤ 200), `UNASSIGNED_MAIN_TITLE` "New mission", and a replaced Main's " · replaced" suffix, never re-synced. RPCs `missions.create { name?, code?, repos?, goal? }` (a bad or taken code is refused before roles or the home are touched) and `mission.ensure { missionId, replace? }`; errors `E_MISSION_INVALID`, `E_MISSION_WRITE_FAILED`. The Command Center's `new-beads-mission` opens the New mission form (§3.3).
- **Replacement (§3.4).** `mission-replace.ts` `replaceMain(missionId, newMainId, reason, deps)` is the one path for `mission.ensure` replace, a cleared conversation, an outdated Main's handover and the fallback switch; a Main never replaces itself. `outbox.ts` `mainTargetOf` re-resolves a record addressed to any Main of the mission — or whose `requestId` is an `m:` card or a mission id — at each attempt; while an open mission has no Main the record stays `pending`. `notice-queue.ts` `retarget`; `request-registry.ts` `reassignManager`; `agent-bindings.ts` `reparent`. The successor claim (§3.3) keeps a successor labelled with the mission even when it appears before the old Main is archived, prefers it to an unlabelled one, and never claims the Main of another open mission. A Manager whose binding names a mission it no longer leads is refused by `bm_create_worker` (`REPLACED_MAIN_MESSAGE`).
- **Legacy (§3.6).** `mission-legacy.ts`: `migrateWorkspace` (idempotent; `legacyCodeOf`: the folder's first 4 letters or digits in upper case, made unique with a digit), `createLegacyMigration` at the first Paseo handle, `handleManagerEnsure` behind `manager.ensure`, `adoptComposerManager` at `agent.created`. Extra Managers raise `outdated-agent` with `EXTRA_MANAGER_DETAIL` and the mission's id; the Inbox offers "Replace Main" / "Open Main" through `mission.ensure` (alerts carry an optional `missionId`).
- **Tools (§4, §5).** `mission-tools.ts` (`bm_mission`, `bm_mission_start` — settled at the turn's end through `proposed-mission-starts.ts` —, `bm_mission_update`, `bm_answer_worker`, `tellMain`); an applied or kept `m:` card is told to the current Main by an outbox `message` whose `requestId` is the `m:` id. `create-worker.ts` (the brief's `mission:`, `plan:`, `Mission contracts touching <repo>:` and `Project memory (<repo>):` lines). `memory-tools.ts`; `repo-tool.ts` `repoIn`. `peer-tools.ts`: `askMainText`; `bm_link_workers` turns the newest open `ask-main` into a `worker` link, else creates a taken one, its introductions `peer-message`s in each Worker's repo outbox. `owner-question.ts` with `mission-tools.ts` `otherMissionCardOf`: the card for another mission's work (§4.1). Automatic memory entries come from `decision-store.ts` `rememberOwnerAnswer`.
- **Lookups (§6).** The materialiser's `inRepoOf`; proposed answers carry their repo; the collector's `mainReposOf`; `listWorkspaceAgents` shows the Main as a Worker's parent; the stall watcher skips plugin homes.
- **Who answers (§8).** `shared/autonomy.ts` the switch (`ANSWER_SWITCHES`, `answerSwitchOf`, `cellsOfAnswerSwitch`, `mainAnswersClass`); `shared/authority.ts` `deciderOf`; RPC `mission.answer-switch` (ADR-053). `ownerOnly` is guarded by `ownerFactOf` / `OWNER_FACT_PHRASES` (English and Vietnamese, NFC, curly apostrophes) and refused on every non-owner path.
- **Test safety.** `test/setup/no-real-installers.ts` points `PASEO_HOME` at a temporary folder and drops the agent's `PASEO_*` variables, so no test reaches a real daemon.

## 17. As built — Phase 2 (2026-10-09)

*Retired by [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) decision 1 (2026-12-03):* the modules behind §9 — `governor-figures.ts`, `governor-store.ts`, `governor-conflicts.ts`, `mission-split.ts`, the governor's brief, the event bus, the Orchestrator's tools and `orchestrator.md` — are removed. Their stores (`orchestrator/wakes.json`, `dangers.json`, `interventions.json`, `arbitrations.json`) are no longer written; the evaluation's replay still reads the first three from older builds (evaluation design §4: A-7, A-12, A-13). The text as built is at the `v0.9.0` tag; the [acceptance record](../archive/operations/paseo-bm-missions-governor-acceptance-20261009.md) is archived.

## 18. As built — Phase 3 (2026-10-10)

The modules behind §10 ([visual check and acceptance](../operations/paseo-bm-missions-screen-acceptance-20261010.md)):

- **RPCs** (`server/missions-rpc.ts`, registered by `registerMissionsRpcs` after the Missions home):
  - `missions.list` and `mission.get` read only. A closed mission's live Workers come from the roster.
  - The Main state is taken from one Paseo agent list: `idle` → idle, `running`/`initializing` → working, `error`/`closed` → stopped, missing, archived or none → none.
  - Questions are the unsettled `q:` decisions of the roster's requests in their repos plus the open `m:` cards. A row is `blocked` when an owner question of it is open or its Worker's newest report says so.
  - Links are live peer links in either direction by partner repository (plugin homes left out). The journal is the newest 50 lines (`MISSION_PAGE_JOURNAL`).
  - `mission.change` drops parts that change nothing (the same name, the same code, a repository already in the charter) and refuses an empty change ("nothing to change"). It checks `missionChangeRefusalsOf` (shared with the `m:` card path), applies `applyMissionChange`, writes a `charter` line by `owner` ("The owner changed the mission from the Missions screen: …"), tells the Main with the mission id as the reference, and retitles and relabels it (`syncMainAfterChange`, shared with `applyMissionDecision`).
  - `memory.list` lists the repo's active entries, newest first, at most 300 (`MEMORY_LIST_LIMIT`); the owner's precedents are retired (ADR-053 decision 3).
  - `mission.answer-switch` writes through `mission-autonomy-store.ts` `setSwitch` and adds a journal line when the switch changes.
- **Client.**
  - `client/missions-model.ts` holds the pure views and the words of §10.3: `missionCardOf`, `missionListOf`, `missionPageOf`, `requestRowsOf`, `beadsSourcesOf`, `repoBeadsOf`, the switch's words and `answersConfirmDialog`, `missionDraftErrors`, `memorySourceOf` (a source that already names the owner or carries the date says neither twice), `closeMissionDialog` (a `danger` confirm). Constants: `CRITERIA_SHOWN` 4, `JOURNAL_DESKTOP` 5, `JOURNAL_PHONE` 20, `REQUESTS_SHOWN` 8, `READY_SHOWN` 5.
  - `client/missions.tsx` `MissionsScreen` keeps one of four places: the list, a page, New mission, or memory (which remembers the page to go back to); `ProjectMemory` opens from the charter's repositories. Cards in a row grow to one height, as the artboards' grids do. The New mission form is one state, reset on New, Cancel and success, and Create waits for the `effects` confirmation. `RequestsCard` and `BeadsCard` are hook-free and shared with the Beads tab (`MissionBeadsPanel`).
  - The Inbox names a mission's `m:` cards by their mission ("Mission AIX · AI Assistant ↔ xOne", from `missions.list`, read every 60 s, `MISSION_NAMES_STALE_MS`) and their asker as "Main".
  - `ConfirmDialog.confirmKind` (`danger` or `primary`) styles the confirm button.
- **Departures from the artboards, kept on purpose:**
  - The switch's cells and the chips are local components: the shared `Segmented` fills the chosen cell with `surface2`, and the shared `Chip` is muted capitals; the artboards use the accent and normal case.
  - The artboards' governor chip, Mission level card and Workers by repository are replaced by the switch card, the Requests card and the Beads card (ADR-053 decisions 3 and 8), which no artboard shows.
  - On a phone, "Closed · n" opens the closed missions.
  - The memory view has a back link and, from a mission, its repositories as chips.
  - A closed mission's page hides Open Main, Rename, Close mission and "+ Add".
  - New mission needs at least one repository.

## 19. As built — the review of 2026-10-10

What stands from the review of Phases 1–3 and the owner's answers of that day (the fixes themselves are folded into §16–§18; what it said of the event bus, the Orchestrator, `command-send.ts`, the re-plan window and the advice cadence is retired with them by ADR-053):

- **`f:` incidents** of a mission request reach its current Main through the durable channel; it resolves them with `bm_answer_fallback` (ADR-040, mission runtime design §4.5.1). Outside a mission they are the owner's (§8).
- **Predictions:** a stored `prediction.orchestrator` or `prediction.main` still parses; no rule recommends any more (`deciderOf`).
- **`bm_ask_project` is the Worker's only:** a Main calling it gets "Unknown tool", and peer tools run per role only what that role lists.
- **The Main's answers in the owner's view:** `isDecidedForOwner` counts `by: main`, so a Main's answer is in "Decided for you" and the owner overrides it (the corrected answer reaches the Worker through `override:<id>`); every view names it "the Main", never "you".

## 20. One governor, a mission per wake (ADR-032, 2026-10-10)

REQ-197 → REQ-201. *Retired by [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) decision 1 (2026-12-03):* the Orchestrator, its wakes and the worker danger watch. The text as built is at the `v0.9.0` tag.

### 20.1 A mission per wake (REQ-197)

*Retired:* the event bus's mission groups and the Orchestrator's mission brief. The notice queue keeps its groups and `first` items (`notice-queue.ts`): the Main's channel sends one group, and a Main's compaction at its ceiling goes `first` (§9.5).

### 20.2 A disposable conversation (REQ-198)

*Retired:* the Orchestrator's replacement by load. A live Orchestrator is retired and archived when idle (§9.1).

### 20.3 `danger` to the Main first (REQ-199)

*Retired:* the worker danger watch, its `danger` alert, the danger log and the governor's backup stop. `BM-SIGNAL` stays the first line of the plugin's signal notices to a Main: `stalled` (the stall watcher), `overlap` (`lane-overlap.ts`) and `replaced` (`owner-words.ts`). Safety rests on the role's limits, review, the integration card and Paseo's own permission prompts (ADR-053 decision 4).

### 20.4 No project-era residue (REQ-200)

*Retired:* `bm_note` and the Orchestrator's notes. Project memory keeps the owner's standing decisions (§2.5); entries an older `bm_note` wrote stay as `decision` entries.

### 20.5 Measured before splitting (REQ-201, A-13)

*Retired:* nothing writes `orchestrator/wakes.json` or `orchestrator/dangers.json` any more. A-13 (evaluation design §4) still reads an older build's files, so a window before the upgrade reads as before.

### 20.6 Compatibility

The `orchestrator/` folder stays: it holds the Main's compactions (`compactions.json`), and `cleanup` deletes it with the rest. An older build's `wakes.json` and `dangers.json` there are only read by the evaluation's replay.

## 14. Revision History

Rows before 2026-10-15 are archived in [paseo-bm-missions-revision-history-to-20261015.md](../archive/design/paseo-bm-missions-revision-history-to-20261015.md); git holds the full audit trail.

| Date | Author | Change |
|---|---|---|
| 2026-10-20 | Claude (as built, ADR-035 Phase 6) | §9.2 review-cap figures, drift by trigger and `metAt`; §9.3 reset after the quiet window, held families and the daily digest, the step-4 gate; §9.4 four command pools, free repeats (delivery line design §5, §8) |
| 2026-10-21 | Claude (as built, ADR-035 Phase 8) | §9.6 the conflict source is the overlap of mission branches' diffs; writer collisions between missions retired (delivery line design §3, §4.7, §4.9) |
| 2026-10-21 | Claude (as built, ADR-035 Phase 9) | §2.1 contracts' status and agreements; §2.6 typed link messages (delivery line design §9) |
| 2026-10-21 | hieu.nt10 (owner request and approval; written by Claude) | §10.2 New mission and the mission page's "+ Add" choose Paseo projects, not workspaces (workspace titles were chat titles and one repository showed once per workspace); repositories are named by their project's name everywhere on the mission page; mockup [mission-projects.html](mockups/mission-projects.html) artboards L, M, N approved as is |
| 2026-10-25 | hieu.nt10 (owner's answers; written by Claude) | §2.5 scope and life of memory entries, the bound counts live entries; §7 the brief's memory budget and the Main's index read ([ADR-037](../adr/ADR-037-agents-are-given-a-bounded-context.md)) |
| 2026-10-25 | hieu.nt10 (owner's answers; written by Claude) | Pointer to parallel lanes, `after` and `bm_hold_cancel` ([ADR-038](../adr/ADR-038-parallel-lanes-and-a-held-queue.md); delivery line design §19) |
| 2026-10-26 | Codex (owner request, ADR-040) | §19: route delegated request fallback to the Main instead of leaving recovery dependent on an unrelated governor wake |
| 2026-11-10 | Claude (as built, [ADR-045](../adr/ADR-045-a-mission-runs-as-a-supervised-line-of-approved-steps.md) Phase 2) | §4: `steps`, `bm_create_worker` in the line, `bm_hold_release`; §10.2: the line's row on the mission page |
| 2026-11-10 | Claude (as built, [ADR-045](../adr/ADR-045-a-mission-runs-as-a-supervised-line-of-approved-steps.md) Phase 1) | §4: `plan` holds only one-line steps, an older plan reads possibly stale; §9.2, §9.3, §9.4, §9.7: no `mess` or `drift` nudges, by code or by the Orchestrator |
| 2026-11-16 | Claude (owner request: documentation review) | Checked against the code and condensed: §16–§19 as-built logs cut to the current module map, §15 phases to a line, history removed; §2.1 schema's `workspaceId`, `placements`, `repoAliases`, `mergedInto`, `metAt`; §2.5 no memory-bloat figure; §3.5 the brief renders the mission state; §4 the Main's nineteen tools (`bm_answer_fallback`, `bm_owner_question`, `bm_hold_cancel`, `bm_split_mission`; no `bm_ask_project`); §8 the authority resolver (`deciderOf`), no 10-minute Main window; §9.2 the line's figures; §17 figure ids, bounds and pools, conflicts by overlap and links; §20.3 `BM-SIGNAL` through the Main's channel; rows before 2026-10-15 archived |
| 2026-12-03 | Claude (owner decision, ADR-052) | §11: `ownerOnly` is taught by `bm_questions`'s field, not by `worker.md` |
| 2026-12-03 | Claude (simplification P7, [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md)) | Title and header (the PRD merged into one); §1, §2.1, §2.2, §2.3; §2.4 the mission level is the mission's switch (owner, technical, effects) with its conversion; §2.5 standing decisions, no precedents; §2.6 links only inside a mission; §3.1–§3.6 the home and the Main without the Orchestrator, handoffs or commands; §4 seventeen tools, `bm_owner_question` `otherMission`, retired tools; §4.1 the other-mission card; §5; §6 removed modules' rows; §7; §8 one rule and one switch; §9 and §9.1–§9.7 retired (stall watcher, lane pass; §9.5 a Main's compaction); §10–§10.4 three screens, the switch card, Requests and Beads cards; §11; §12; §13 rollback; §15–§19; §17 and §20 retired, the governor acceptance record archived |
| 2026-12-03 | Claude (simplification end-to-end review, [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) decision 3) | §2.4: `newMissions`, where new missions start, read once from the owner's 0.9.0 repository policy; `effects` stored as level 4's cells. |
