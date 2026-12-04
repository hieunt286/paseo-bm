# paseo-bm guide

The complete reference for `paseo-bm`. For a short overview and the quick start, see the [README](README.md). For a guided tour, see [paseo-bm.erai.pro](https://paseo-bm.erai.pro).

## Contents

- [Before you install: read these warnings](#before-you-install-read-these-warnings)
- [Requirements](#requirements)
- [Install](#install)
- [The Beads Manager screen](#the-beads-manager-screen)
- [Missions: one Main per goal](#missions-one-main-per-goal)
- [Who answers a question](#who-answers-a-question)
- [Working with the agents](#working-with-the-agents)
- [Inbox: what needs you](#inbox-what-needs-you)
- [Stuck work](#stuck-work)
- [Rollover: sessions stay small](#rollover-sessions-stay-small)
- [Settings](#settings)
- [Trace storage](#trace-storage)
- [Everything paseo-bm writes](#everything-paseo-bm-writes)
- [Agent skills](#agent-skills)
- [Updating](#updating)
- [Removing paseo-bm](#removing-paseo-bm)
- [Coming from the `npx` install](#coming-from-the-npx-install)
- [Troubleshooting](#troubleshooting)
- [Known limits](#known-limits)

## Before you install: read these warnings

> [!WARNING]
> **1. Plugin trust.**
> Paseo plugins run **without a sandbox**. The paseo-bm plugin runs inside the Paseo daemon with the same access to your machine as the daemon itself: files, processes, credentials and network. Install it only if you trust this package. Paseo's own plugins switch is what allows any plugin to run at all; paseo-bm never writes it.

> [!WARNING]
> **2. Agent tools apply to every agent: `daemon.mcp.injectIntoAgents`.**
> The Main and the Worker need Paseo's tools to create, message and stop other agents. Paseo grants those tools to **every agent on this machine**, not only to paseo-bm's roles. Once the switch is on, any agent can create, prompt and stop other agents, which means it can start work and spend money on your model providers.
>
> Nothing turns it on for you. **Settings → More → Agents → Allow agent tools…** asks first, with that warning, and records what the switch was before so **Remove paseo-bm's settings…** can put it back. Until you press it, Beads Manager does not start: an agent only gets Paseo's tools when it is created, so a Main started before the switch was on could never create a Worker.

> [!WARNING]
> **3. Installing skills runs someone else's tool.**
> **Settings → Tools & skills → Install skills…** runs the third-party `skills` CLI, which downloads from [cuongntr/agent-skills](https://github.com/cuongntr/agent-skills) (another author's repository) and has its own data collection. The exact command is shown before it runs, and paseo-bm never writes to your skills folders itself.

> [!CAUTION]
> **4. Agent permission modes, and rules that only instructions enforce.**
> - **The Worker** is created in its provider's **no-prompt mode**: Claude `bypassPermissions`, Codex `full-access`, or the equivalent for other providers. Paseo does not ask you to approve its commands.
> - **The Reviewer** is created in **auto mode** (Claude `auto`, Codex `auto`), which does not grant full or network access. The plugin sets this itself, and moves a Reviewer out of a full-access or planning mode even if the Worker asked for one.
> - **The Main** runs in the mode of its `bm-manager` profile. Its instructions forbid changing anything itself (files, beads, code, configuration, builds, tests) and reading secrets. Paseo's tools to kill or archive agents and to answer permission requests are switched off for it. Nothing else holds it to its instructions, so choose the `bm-manager` profile's mode with that in mind.
>
> The Worker's limits — nothing leaves the workspace without your yes, nothing it did not create is destroyed, no secrets are read, no check is made to look green — come from its role instructions; no code holds a command before it runs. What code does hold: a Worker pushes its mission branch and opens a merge request only after your yes on the integration card, one per mission and repository. Review `git diff` before you merge.

> [!NOTE]
> **5. Agent conversation is recorded on this machine.** From the first turn after the plugin loads, it writes one record per agent turn into `~/.paseo-bm/traces/`, so it can follow each request: its reports, checks, stalls and size. Records contain the text your agents sent and received, including anything quoted from your repository. Nothing is uploaded. See [Trace storage](#trace-storage).

Your requests and source code go to the model providers you choose for each role. paseo-bm has no telemetry.

## Requirements

| Requirement | Detail |
|---|---|
| Operating system | macOS or Linux. Native Windows is refused. WSL reports itself as Linux but is not covered by testing. |
| Paseo | Paseo desktop at **0.9.0 or newer**, with its daemon running (which usually means the Paseo app is open). 0.9 is where Paseo learned to install a plugin from npm, the only supported install path. `plugin/paseo-plugin.json` declares `requirements.paseo: ">=0.9.0"`, so an older daemon refuses the plugin. |
| Beads tools `br` ([beads_rust](https://github.com/Dicklesworthstone/beads_rust)) and `bv` ([beads_viewer](https://github.com/Dicklesworthstone/beads_viewer)) | **Required for the agents**: the Worker manages beads with `br`, and agents use `bv`'s `--robot-*` views. You do not need them beforehand: **Settings → Tools & skills** installs a missing one after you confirm the command. |
| A logged-in agent provider | At least one provider Paseo offers (for example Claude or Codex), logged in with that tool's own login. paseo-bm never handles credentials and never runs a login command; **Settings → More → Agents** shows the command for you to run. |
| Network | Needed for Paseo to fetch the package, for **Install skills…** and **Install `br…` / `bv…`**, and for the daily update check of `paseo-bm-plugin` on npm. A Worker pushes a mission branch only after your yes. Nothing else reaches the network. |

No `sudo` is needed, and nothing is written to your machine until you open the plugin.

## Install

Needs Paseo 0.9.0 or newer. Paseo installs the plugin from npm:

```bash
paseo plugin add npm:paseo-bm-plugin
```

Paseo has no hook that runs at install time, so paseo-bm does its setup the first time you open **Beads Manager** or its **Settings**.

### What happens the first time you open it

1. **The three roles are created**, if they are missing: the provider aliases `bm-manager`, `bm-worker` and `bm-reviewer` and their agent profiles, on the first provider Paseo reports as available and its first model. When a provider of another model family (Claude is Anthropic, Codex is OpenAI) is also signed in, a new Reviewer goes to it, so its review does not share the Worker's blind spots. Existing entries keep your provider, model and mode. **Settings → More → Agents** is where you change them.
2. **Settings says what is still missing**, one line per group ("Agent tools off", "Missing bv", a provider not signed in). Three steps are buttons, because each grants something and nothing runs before you press it:

   | Step | Where | What pressing it does | Why it needs a press |
   |---|---|---|---|
   | **Allow agent tools…** | Settings → More → Agents | Turns on Paseo's `daemon.mcp.injectIntoAgents` | It applies to **every agent on this machine**. paseo-bm records the previous value, so removal can put it back. Without it the Main cannot create a Worker. |
   | **Install skills…** | Settings → Tools & skills | Runs the third-party `skills` CLI once, with the exact command shown | It downloads from [cuongntr/agent-skills](https://github.com/cuongntr/agent-skills) (another author's repository), which has its own data collection. It can take up to 5 minutes. |
   | **Install `br…` / `bv…`** | Settings → Tools & skills → Command-line tools | Runs the beads tool's own documented install command | It downloads and runs someone else's install script. The exact command is shown first. |

3. **Sign-in.** **Settings → More → Agents** lists each provider your roles run on and whether it is signed in, with the command that provider's own tool documents. You run it.

## The Beads Manager screen

Open **Beads Manager** in Paseo's sidebar. It opens on the **Inbox**; three tabs switch **Inbox · Missions · Settings**. The Inbox tab and the sidebar item carry the number of things that need you, and the sidebar item shows an icon when an update is available.

- **Inbox** — [what needs you](#inbox-what-needs-you).
- **Missions** — every mission, and **New mission**. A mission's page has **Open Main**, **Rename** and **Close mission**; its charter (goal, repositories with **+ Add**, done criteria); **Who answers Workers' questions**; its **Requests** with their phase and tier; the **Beads** of each repository; **Repositories** (lane, branch, and the push and merge request yes with **Revoke** and **Ask me again**); the **Main** history; **In flight** (each request, whom it waits on, open questions, what the Main asked you, live links); and **Contracts**, **Journal**, **Plan** and **Project memory**.
- **Settings** — [below](#settings), including Tools & skills.

Elsewhere in Paseo:

- **Command Center:** **Open Beads Manager** (in a repository: the Main of the mission that holds it), **Open Beads mission** (that mission's page, or the Missions list), **Open Beads Inbox** and **New mission**.
- **The Beads tab** (the **+** menu of a workspace's tab bar), the **Beads** button on a workspace header and, on a phone, the **Beads** pill above a paseo-bm agent's composer: the beads and requests of the workspace's mission.
- **Panels:** **Beads agents** shows the Main → Worker → Reviewer tree; **Beads in this chat** lists the beads a chat named, each with **Ask Manager to implement**, **Close…** and **Delete…** (confirmed first, carried out by a Worker that checks the bead first).
- **Slash commands:** `/bm-worker-new <what you want done>` gives the Main a new request; `/bm-worker-stop-all` asks every running Worker and Reviewer in the workspace to stop.

## Missions: one Main per goal

A **mission** is one goal you name — "Ship card payments", "Upgrade the AI assistant" — with the repositories it needs. Each mission has a **Main**: a Beads Manager labelled with the mission, the only coordinator of its work. Many missions run at once.

- **Creating one.** **Missions → New mission** (or **New mission** in the Command Center): a name, a short code of 2 to 8 capitals or digits starting with a capital (`XAI`), a goal, the repositories, and [who answers Workers' questions](#who-answers-a-question). **Create and open Main** starts its Main, which drafts the rest of the charter with you (non-goals, done criteria); you confirm it on a card.
- **Where it lives.** Paseo's sidebar shows one project, **Mission-List** (the folder `~/.paseo-bm/missions/Mission-List`), with one workspace per mission titled `<CODE> · <name>`, where its Main works. A Beads Manager you open yourself in a mission's workspace becomes its Main when the mission has none running.
- **Work in each repository.** A request lives in the repository of its Worker. The Worker writes in the mission's own Paseo worktree of that repository, on the branch `m/<CODE>/<repo>`, so two missions never write one checkout. Creating Workers is always the Main's own call, inside the line's rules: in any repository of the mission, several when the work splits. It links two Workers that must agree so they talk directly, and records what they settle as a contract. Links stay inside a mission.
- **One request at a time: the supervised line.** A larger ask becomes ordered steps, each with acceptance criteria, which you approve once on one card. paseo-bm starts each approved step in turn when the one before passed its finish gate: finished, reviewed where its size needs it, its checks seen to pass, its commit made. A next step outside the approved ones is new work, which the Main starts without asking. While a step runs, new work you ask for is held and runs next; work runs side by side only on your explicit word ("in parallel"). A failed gate, a stalled step or a stop halts the line, and the Main tells you what can be done. **Settings → Coordination → Supervised line** (on by default) turns this off for every mission: held work then starts when the request before it finishes.
- **Commits, pushes and merges.** A Worker commits on the mission branch when it finishes. Pushing that branch and opening or updating its merge request waits for your one yes per mission and repository, on the integration card; the mission page shows it and lets you revoke it. A second yes per mission and repository lets a request that passed its gate fast-forward your local integration branch to its commit. Merging on the forge, tagging and any other push stay yours.
- **Work for another mission.** When a request needs work that belongs to another mission, you get one card: **Send it to mission `<CODE>`'s Main as a request**, **Add `<repo>` to mission `<CODE>`**, or **Not now**. Adding a repository, moving a request to another mission, and changing the goal, name or repositories are always your cards. Only you close a mission; a Worker still at work must stop first.
- **The mission is the record.** Every event that changes what is in flight is written to the mission: its roster, journal and decisions. A Main's context is compacted in place when it reaches 150,000 tokens or 60 % of its window, whichever comes first, and it carries on from the mission's state; a new Main is created only when compaction cannot help, and its first reply says it took over.
- **Project memory.** Each repository keeps a memory — your standing decisions, conventions and facts Workers settled, each with its source. The Main reads it into every Worker's brief; **Project memory** on the mission page shows it.
- **Resting agents.** When Paseo closes a Main or a Worker but keeps its session, paseo-bm wakes it only for something it waits on. A delivery that fails raises **A report or message could not be delivered**, the request reads `undelivered`, and the Main is told.
- **Earlier versions and moved workspaces.** A repository you used before missions existed keeps its Manager as the Main of a one-repository mission named after it. If a repository's workspace is archived and you open its folder again, the new workspace counts as the same repository once paseo-bm can prove it (the recorded folder, and one of the mission's branches in its git); otherwise creating a Worker there is refused with what to do.

## Who answers a question

Every question has one decider, named when it opens.

**Always yours, whatever the mission's switch:**

- pushing a mission branch and opening its merge request (the integration card), and moving your local integration branch;
- a fact only you know (a login, an id, a port);
- the Main's own questions and the mission's cards, such as work for another mission;
- an option that carries an effect (push, publish or deploy, real data, a migration, a security change, a cost, a dependency): a question whose every option carries one comes to you;
- every question of a request outside a mission.

**The mission's switch**, **Who answers Workers' questions** on the mission page and in New mission, decides the rest of a Worker's questions:

| Position | The Main answers | You answer |
|---|---|---|
| **You** | nothing | every Worker question |
| **Main: technical** (new missions start here on a fresh install) | scope inside the goal, preference and reversible-technical questions, with an option that has no effect | the rest |
| **Main: technical + effects** | also security, data, release, cost, dependency and environment questions, still only with an option that has no effect | options with effects |

Choosing **Main: technical + effects** asks you to confirm first, with Cancel first. The switch governs questions only: staffing is always the Main's. The Main's answer grants nothing. A mission from 0.9.0 keeps what it had: level 4 or delegated effects reads as technical + effects, levels 2 and 3 as technical, 0 and 1 as You. After an upgrade from 0.9.0, new missions start where your repository autonomy implied: **Main: technical + effects** when every repository it named delegated all six effect classes (Full auto), **You** when it delegated nothing, else **Main: technical**. New mission shows that start, and you can pick another there.

**Correcting the Main.** What the Main answered for you shows in the Inbox under **Decided for you**. **Override** takes it back: it returns to you as a question, and your answer goes to the same agent and replaces the first (work already done is not undone; the Worker is asked what changes).

**Provider limits.** When a provider stops an agent at its usage limit, a mission request's incident goes to its Main, which switches to the role's fallback, waits for the reset or leaves it to you; outside a mission the card is yours.

## Working with the agents

### Ask the Main

Open a mission's Main with **Open Main** on its page, from its workspace in Mission-List, or with **Open Beads Manager** in a repository. Describe what you want in normal chat. The Main:

- **answers a question itself when reading answers it** — where a request stands, what the beads, a file or git say — and changes nothing itself: no file, bead, build or test;
- for a change, **creates one Worker** in the repository the change belongs to, passes your request on **verbatim** and adds no requirements of its own. Your words about a running request go to its Worker; more work on a finished one becomes a continuation with a new Worker;
- **keeps the work aligned with your goals**: it compares the Worker's restated goal with your words at `received`, and asks you on a card when a request goes against them;
- answers a Worker's question only where [the switch](#who-answers-a-question) lets it;
- tells you the Worker and the request id (`req-<UTC time>`), and once any skills the Worker's tool is missing;
- replies in your language, in a few lines.

### The Worker sizes the request

The Worker sizes the risk of what it designs, not the diff: **Large** is hard to undo or changes what others rely on (an interface, a format, stored data, a recorded decision); **Small** is one clear, local change a check can prove; **Medium** is everything else. It tells you the size and why; you can override it.

| | Small | Medium | Large |
|---|---|---|---|
| Beads | none | written by hand | from a plan, or by hand |
| Review batches | none, unless you ask | the implementation | the documents and beads, then the implementation |
| Review calls per request (a cap) | 3, only for a review you ask for | 6 | 12 |
| Reports | `received`, `finished` | `received`, `finished` | `received`, `beads-done`, `finished` |

Re-reviews go on while the blocking findings fall, at most 3 per batch. These figures are fixed. `received` and `beads-done` reach the Main as notes it reads at its next turn; `finished`, `blocked` and `stopped` wake it. Past a request's cap, paseo-bm refuses the next review call and asks you on one card whether to allow more.

**The Worker does only what you asked.** Beads, documents and reviews follow what it designs; a request that needs none gets none. Anything beyond the request is listed as `Suggestion (not done): …`. Choices it could reverse later are its own, listed on its report's `decided` line so you can overturn them. It asks you only about the scope, what cannot be undone or an approved decision, what only you have, and when it is stuck — in one round, at most five numbered questions with options and a recommendation — and it asks before installing dependencies, using the network, migrating real data, deploying or publishing, editing frozen documents, or deleting or merging beads.

**A Reviewer checks each batch.** The Worker creates a fresh Reviewer per batch, fixes the **blocking** findings and asks for a re-review. The Reviewer may run tests and throwaway probes, but changes nothing, uses no network and installs nothing.

### Reports and decision cards

paseo-bm shows its own messages in the agents' chats as cards: who sent it to whom, the time, one status chip, a few lines, one main button, and **Details** for the ids. A Worker's `blocked` report becomes one **decision** card per question, in the Inbox, the Worker's chat and the Main's chat: answer it once, on any copy. Its options are buttons, the recommended one marked **Recommended**, plus **Own words…**. An answer that allows an effect asks you to confirm, Cancel first.

- **Ask back** (**Ask the Worker**) asks the Worker something before you decide; its reply shows on the card, and the question stays open.
- **In words, to the Main:** it matches your answer to the open question and paseo-bm delivers it.
- **In the Worker's chat:** when paseo-bm cannot tell which question you answered, the card reads **Needs confirmation**.
- A question changed by the work is asked again and the old card reads **Superseded**; one you never answered **Expires** when the request finishes.

Answers reach the Worker at its next idle moment, never into a running turn. Messages you type, ordinary replies and other agents' chats look as before.

### Stopping a Worker, and finished agents

- **Stop on a Worker also stops its Reviewers.** The Worker then reports `stopped`, saying where it stopped, and waits for you.
- **Finished agents are archived.** paseo-bm archives Workers and Reviewers whose request and its continuations are finished, that nothing waits for (a delivery, an open question, a link) and that nobody touched for 3 days, at most once an hour. **Settings → Coordination → Archive finished agents** turns this off. Nothing is deleted: send an archived agent a message to bring it back. Mains are never archived.

## Inbox: what needs you

The Inbox groups what needs you by project; **All · Decisions · Alerts** filters it.

- **Needs you** — every open decision, oldest first: the Worker questions the switch leaves to you, the Main's questions and mission cards, the integration and local-merge cards, a review-cap card, an agent stopped by its provider outside a mission. A card you answer stays in place, answered, until you leave the Inbox.
- **Decided for you** — what the mission's Main answered for you since you last looked, with **Override** ([above](#who-answers-a-question)).
- **Alerts** — one line each, details on a tap, and **Open Worker** or **Open Main** where Paseo allows:

| Alert | When |
|---|---|
| **A request stopped moving** | The last step of [stuck work](#stuck-work) |
| **A Worker is waiting for a permission** | At once, until the permission is answered |
| **A request's work does not fit one Worker session: its rollovers stopped** | [Rollover](#rollover-sessions-stay-small) made no progress |
| **Another project has not answered an ask** | A linked Worker has not answered in time |
| **An agent runs on older instructions** | A Main (**Replace Main** starts a current one; the old one stays yours), or an extra Manager in a mission's repository |
| **A fallback action failed; the agent is still stopped** | **Resend to Worker** when a switched Reviewer never appeared |
| **A report or message could not be delivered** | The request reads `undelivered`; the Main is told |
| **An agent was created by the wrong role** · **A Worker created a Reviewer outside its tools** | Checked when an agent is created |
| **Your words restarted a Worker's turn instead of joining it** | Paseo replaced the running turn |

With nothing open, the Inbox says **Nothing needs you.** and offers **Open Missions**.

## Stuck work

Once a minute paseo-bm looks at every request with activity in the last 24 hours, with no model call. A request **stalls** when it is not finished, waits on no question in the Inbox, none of its Workers or Reviewers is running, and nothing happened for **5 minutes** (or it went past its review cap). Code then takes three steps, each once per stall:

1. **The Worker** gets one `BM-SIGNAL stalled` prompt: report its phase, or `blocked` naming what it waits on. A Worker is prompted once until it reports, or resumes on something else, such as its Main's word.
2. **The Main**, 15 minutes later if still stalled, gets one notice with the request, the Worker, how long, and what it waits on. A request outside a mission skips this step and goes straight to step 3, about 20 minutes after it stopped moving.
3. **You**, 30 minutes after the Main's notice, get **A request stopped moving** in the Inbox, naming the steps taken. It clears when the request moves again.

A Worker that you or its Main stopped is not prompted and its Main is not told; the alert comes only if the request is still stalled 45 minutes later. A question the Main should answer and has not counts as a stall of its own: the Main is told after 15 minutes, then you. A Worker waiting on a Paseo permission raises **A Worker is waiting for a permission** at once. When Paseo cuts an agent's turn to deliver a message, an idle Main or Worker gets `BM-INTERRUPTED`, saying the cut was Paseo's, not yours.

## Rollover: sessions stay small

A Worker's session is kept small by ending its request and going on in a fresh one:

- **During a turn.** Each minute paseo-bm reads a running Claude or Codex Worker's context. At the rollover size (**Settings → Coordination → Rollover**, 120,000 tokens by default) it steers `BM-ROLLOVER soft` into the turn: finish the bead in progress and report `finished` with what remains. At 1.5 × that (180,000) it steers `BM-ROLLOVER now`: report at once. A soft notice not acted on within 30 minutes becomes `now`.
- **At each turn end** the same size is checked again, with fixed figures for beads closed (15), Worker turns (40) and tokens read (50 million).
- **The continuation.** paseo-bm opens a new request linked to the old one, with a new Worker briefed from its records; it keeps the line's slot and the open review batches.
- **A chain with no progress stops.** If two size continuations in a row close no bead, change no file and make no commit, no third one opens: the Main is told the step does not fit one session, and you get **A request's work does not fit one Worker session: its rollovers stopped**.

A Main does not roll over: it is compacted in place ([Missions](#missions-one-main-per-goal)).

## Settings

One scrolling screen:

- **Updates** — the installed and latest version, **Check for updates** and **Update now** ([Updating](#updating)); **Release notes** for each version, with a link to its GitHub release.
- **Coordination** — three cards, for every mission:
  - **Rollover**: **A Worker's context reaches** (120,000 by default), saved with the card's **Save**; **Use the defaults** puts it back.
  - **Supervised line** (on by default): [one request at a time per mission](#missions-one-main-per-goal).
  - **Archive finished agents** (on by default): [after 3 untouched days](#stopping-a-worker-and-finished-agents).

  **Reset coordination to defaults** fills the rollover size with its default; the switches stay as they are. Everything else (a Main's compaction, the review cap, the other rollover figures) is fixed, and review of Medium and Large work is always on.
- **Tools & skills** — **Skills**: each required and optional skill, whether each agent has it, and **Used** (Worker reports that named it in the last 30 days); **Check again**, **Install skills…** (or **Update all**) and the command to copy. **Agent tools by role**: what Paseo's agent tools and paseo-bm's own tools let each role do. **Command-line tools**: whether `br` and `bv` are on the daemon's PATH, their versions, and **Install `br…` / `bv…`**.
- **More → Agents** — each role (Manager, Worker, Reviewer): provider, model, thinking and mode, and the instructions it is created with; a note when the Reviewer shares the Worker's model family. Changes apply to agents created afterwards. Each role has a fallback chain of up to 3 entries, and a policy **On a usage limit**: **Ask me** (an incident card, [decided](#who-answers-a-question) by the mission's Main or you) or **Off**. Also each provider's sign-in, and Paseo's agent tools with **Allow agent tools…**.
- **More → Data** — the data folder and how it was found; **Trace storage** per workspace; the version; **Remove paseo-bm's settings…**.

## Trace storage

Records live in `~/.paseo-bm/traces/`: one directory per workspace, one file per month, directories `0700` and files `0600`, secrets masked before anything is written.

- **paseo-bm never deletes traces on its own.** When the store grows past a threshold, Settings warns you. Set it in Paseo's settings → **Beads Dashboard** (200 MB by default; it applies to every workspace on this machine).
- **Settings → More → Data → Trace storage → Clean up…** deletes a workspace's traces older than 30 days, or all of them, and moves the history of a workspace Paseo no longer has onto one that exists. Each action first shows what would go and asks, Cancel first.
- **Deletion is irreversible**, and removes only paseo-bm's recording: beads, documents, agents and Paseo conversations are untouched. An update never deletes the store.

## Everything paseo-bm writes

The data folder, Paseo's configuration, and — for missions — Paseo workspaces and git in your repositories. paseo-bm writes nowhere else.

### The data folder: `~/.paseo-bm/**`

The plugin creates it when it first needs it, mode `0700`. It is found in three steps: the environment variable `PASEO_BM_HOME` (must be absolute), the pointer `~/.paseo-bm/home.json` (written only by the migration command), then `~/.paseo-bm`. A candidate that is, or contains, your home directory, Paseo's directory or an agent configuration directory is refused, and paseo-bm then stops rather than split your data across two places. **Settings → More → Data** shows the folder in use.

| Path | What it is |
|---|---|
| `traces/` | The recorded turns, per workspace and month. **Your data.** |
| `decisions/` | Every decision per workspace — Worker questions, the Main's answers, provider-limit incidents, overrides — with options, answer, what it allowed and what was delivered. Open ones are kept; of the settled ones, the 500 newest. `decisions/threads/` holds the **Ask back** conversations. **Your data.** |
| `inbox/` | `alerts.json` (open alerts and the 500 newest cleared), `seen.json` (when you last looked), `stalls.json` (each stalled request's steps). |
| `coordination/settings.json` | Settings → Coordination. Older sections are carried through unchanged, so 0.9.0 still reads your values. |
| `missions/` | `index.json`; per mission `<id>.json` (charter, plan, contracts, its Mains, worktrees and lanes, your push and local-merge yeses), `<id>.roster.json`, `<id>.journal.jsonl` (newest 5,000 lines), `<id>.decisions.json` (its cards), `<id>.held.json` (held work); `autonomy.json` (each mission's answer switch, stored as the level 0.9.0 reads); `checkpoints.json` and `placement-mode.json`; `Mission-List/` (the Mains' workspaces). **Your data.** |
| `memory/` | Each repository's project memory. **Your data.** |
| `requests/`, `outbox/`, `peers/` | The request registry per repository; deliveries between agents, stored before they are sent; the links between a mission's agents (`peers/links.json`). |
| `orchestrator/` | `compactions.json`, the Main's compactions. Its other files and `home/` folder come from the retired Orchestrator of earlier versions and are read by nothing. |
| `autonomy/`, `handoffs/`, `role-extras.json` | Left by earlier versions (the per-project autonomy policy and precedents, Worker handoffs, extra role instructions). Nothing new is written there. |
| `role-fallback.json`, `role-fallback-state.json` | Your fallback chains and policy from Settings → More → Agents, and the provider-limit incidents (at most 200). **Your data.** |
| `updates/check.json` | The latest `paseo-bm-plugin` version on npm and when it was checked. |
| `ui/` | The plugin's own state: `budget-told.json`, `agent-tools.json` and `agent-bindings.json` (the agents' tool endpoint), `missions-home.json`, `setup-state.json` (what setup did, including the agent-tools switch's previous value). An earlier version's `orchestrator-endpoint.json` is no longer read. |
| `home.json` | A pointer to a data folder elsewhere, written **only** by `npx paseo-bm@0.4.0`. Delete it to drop the pointer. |

Files a 0.3.x install left — `install.json`, `plugin/<version>/` and `backups/` — are read by nothing and never deleted by paseo-bm; delete `plugin/` and `backups/` by hand. Every write goes to a temporary file, is `fsync`ed and renamed into place, mode `0600`, refusing any symlink on the path; a stray `*.tmp-*` file left by a killed run is safe to delete.

**What the cleanup deletes.** With your second yes, **Remove paseo-bm's settings…** deletes `traces/`, `decisions/`, `inbox/`, `coordination/`, `missions/`, `memory/`, `requests/`, `outbox/`, `peers/`, `orchestrator/`, `autonomy/`, `handoffs/`, `updates/`, the three `role-*.json` files and everything in `ui/` except `setup-state.json`. It keeps `home.json`, the 0.3.x files and anything paseo-bm did not create, and lists what it kept.

### Paseo config: `~/.paseo/config.json`

paseo-bm **never** edits this file itself: every write goes through Paseo's own API (`config.patch`) and is read back.

| Key | What paseo-bm writes | When |
|---|---|---|
| `agents.providers.bm-manager`, `bm-worker`, `bm-reviewer` | A derived provider `{ extends, label, paseoTools }` reusing your provider login, with no command and no environment. `paseoTools` is off for the Reviewer; on for the Manager and the Worker, without the tools to kill or archive agents and to answer permissions | Created when missing, the first time you open Beads Manager or its Settings. An existing entry keeps your provider, model and mode; only `paseoTools` is set back to the role's. |
| `daemon.agentProfiles[]` entries whose `id` starts with `bm-` | The role's provider, model, name and notes, appended at the end | Same as above; afterwards only when you save in Settings → More → Agents |
| `agents.providers.bm-<role>-fallback-<n>` (n = 1…3) | A derived provider for each entry of a role's fallback chain | When you save a fallback chain |
| `daemon.mcp.injectIntoAgents` | `true`; the previous value is recorded in `ui/setup-state.json` first | **Only** when you press **Allow agent tools…** and confirm. Put back by **Remove paseo-bm's settings…** |

A `bm-orchestrator` entry left by an earlier version is never written again; the cleanup removes it with the other `bm-*` entries. `pluginsEnabled` and `plugins` belong to Paseo: paseo-bm never writes either.

**For missions, in Paseo and in your repositories:**

- **The Mission-List project** and one workspace per mission.
- **A worktree per mission and repository**, created through Paseo at the mission's first Worker there, on `m/<CODE>/<repo>` off the repository's integration branch (lanes get `m/<CODE>/<repo>-<n>`). When every lockfile matches, paseo-bm clones the root's `node_modules` and `.nx/cache` into it copy-on-write, unless the repository's own `worktree.setup` prepares them. When a repository leaves the mission or the mission closes, a card offers to archive its worktrees; archiving stays yours.
- **Git writes of the plugin itself:** a finished lane fast-forwarded into the mission branch; your local integration branch fast-forwarded to a passed request's commit, only with your local-merge yes; and, only on your tap, a checkpoint commit on a `bm/checkpoint-<date>` branch saving an older mission's uncommitted work. Nothing is ever pushed by the plugin.
- **Archiving finished Workers and Reviewers** ([above](#stopping-a-worker-and-finished-agents)).

### What paseo-bm never writes

- **Agent skills.** paseo-bm only reads skills directories; the third-party `skills` CLI writes there, only when you press **Install skills…** and confirm.
- **Beads tools.** `br` and `bv` are installed by Homebrew or their projects' own scripts, after you see the command.
- Credentials and provider logins: never read, stored or printed.
- Plugins, providers or profiles you or other tools created. Only `bm-*` entries are paseo-bm's.
- Your repository's files, beyond the git writes above: beads are only **read** from `.beads/issues.jsonl`. Changes to your files come from the agents you ask for work.
- Other agents in Paseo: paseo-bm archives only its own finished Workers and Reviewers and never deletes an agent.

## Agent skills

The Worker follows the **feature-workflow** process, which comes from a set of agent skills. paseo-bm runs without them, but **the Worker's results are noticeably worse without them**, so paseo-bm checks for them. Role instructions take precedence over any skill.

- **Source:** https://github.com/cuongntr/agent-skills. This is **another author's repository** (`cuongntr`). paseo-bm does not bundle, maintain, fork or patch these skills.
- **Required skills** (checked and warned about): `feature-workflow`, `reviewing-plan`, `converting-plan-to-beads`, `polishing-beads`, `implementing-beads`.
- **Optional skills** (suggested only): `architecture-premise-audit`, `authoring-workspace-protocol`.
- **Where paseo-bm looks** (read-only): `~/.agents/skills`; Claude Code's `~/.claude/skills` (follows `CLAUDE_CONFIG_DIR`); Codex's `~/.codex/skills` (follows `CODEX_HOME`); Pi's `~/.pi/agent/skills`; OpenCode's `~/.config/opencode/skill`. Symlinked skills count as present. Only names are compared, not versions.

**paseo-bm never installs skills itself.** When required skills are missing, **Beads Manager → Settings → Tools & skills** shows the exact command and **Install skills…**. Pressing it asks once more, then runs that command — a constant: nothing you type reaches the shell — with a 300-second limit, its output shown with secrets masked. The command, which you can also copy and run yourself:

```bash
npx -y skills add cuongntr/agent-skills -g -a claude-code codex -s feature-workflow reviewing-plan converting-plan-to-beads polishing-beads implementing-beads -y
```

- **Skills are installed as symlinks**, so all your agents share one copy of each skill.
- **The `skills` CLI is a third-party tool with its own data collection.** paseo-bm's no-telemetry promise does not cover it.
- A failure, a timeout or a missing network is reported in Tools & skills and changes nothing else; the agents keep working, with lower quality.
- paseo-bm never removes skills, and removing paseo-bm does not touch them. Remove them with the `skills` CLI (`npx skills --help`).

When the Worker's provider lacks a required skill, the Main tells you once, with the command, and still hands over the work.

## Updating

**Settings → Updates** checks `paseo-bm-plugin` on npm once per local day, or when you press **Check for updates**. **Update now** asks you to confirm, then runs `paseo plugin update paseo-bm` and the plugin reloads. You can also run it yourself:

```bash
paseo plugin update paseo-bm
```

An update never touches the data folder, and your `bm-*` entries keep the provider, model and mode you chose. A Main created by an earlier version runs on older instructions: the Inbox offers **Replace Main**, and an idle Main with work is handed over by itself. Workers and Reviewers end with their request.

**From 0.9.0.** The Orchestrator is retired: a running one is renamed "Beads Orchestrator (retired)" and archived once idle (its `home` workspace stays yours); its open cards, and open mission splits, merges and arbitrations, are withdrawn; links between missions or between projects are closed, and both sides told; each mission's level becomes its answer switch ([Who answers](#who-answers-a-question)). Files of removed features stay in the data folder, read by nothing, until the cleanup deletes them.

Downgrading is not promised in general ([ADR-022](docs/adr/ADR-022-retirements-after-code-review.md)). 0.9.0 reads what this version writes — the switch as its mission level, your coordination values — except a card about work for another mission, which it drops: answer or dismiss those first.

## Removing paseo-bm

Two steps, in this order.

1. **Settings → More → Data → Remove paseo-bm's settings…**, then confirm. This removes every `bm-*` provider and agent profile from Paseo (the roles and their fallback aliases) and, if paseo-bm turned Paseo's agent tools on, puts that switch back. A second, separate question asks whether to delete the plugin's data as well ([what it deletes](#the-data-folder-paseo-bm)); the default keeps it.
2. **Remove the plugin:**

   ```bash
   paseo plugin remove paseo-bm
   ```

Paseo has no hook that runs when a plugin is removed. **If you skip step 1**, the `bm-*` providers and profiles stay in your configuration and the agent-tools switch stays as it is; put the plugin back and press the button, or delete those entries in Paseo's own settings. The data folder stays too; delete `~/.paseo-bm` yourself if you want it gone.

What the button never touches: agents you created, Mains included, and the workspaces in Paseo — the Mission-List project, the mission worktrees and, from an earlier version, the Orchestrator's `home` (archive or remove them yourself; an agent fails on its next turn without its role); the mission branches in your repositories; your skills, `br` and `bv`; and anything in the data folder paseo-bm did not create. `ui/setup-state.json` always survives, because it records that you removed the settings — without it, one plugin reload before step 2 would create the roles again.

Skills are removed with the `skills` CLI, not by paseo-bm.

## Coming from the `npx` install

If you installed paseo-bm before 0.4.0, the plugin on your machine is a **directory install**: Paseo points at `~/.paseo-bm/plugin/<version>/`. It never updates by itself, and installing the npm package on top of it is refused by Paseo with exactly:

```
Plugin ID "paseo-bm" is already configured; choose another ID with --id
```

**Do not choose another id.** Two copies of paseo-bm would both create roles and both inject instructions into your agents. The one supported fix is to run this once:

```bash
npx paseo-bm@0.4.0
```

That is all the `paseo-bm` command does in 0.4.0, its last release. It removes the directory plugin, installs `npm:paseo-bm-plugin`, and — if that fails — puts the directory install back exactly as it was. Your data folder, your roles and Paseo's switches are left alone; it marks `install.json` as migrated and, when your data folder is not `~/.paseo-bm`, writes the pointer `~/.paseo-bm/home.json`. It writes only `<install home>/install.json`, `<install home>/ui/setup-state.json` and `~/.paseo-bm/home.json`, and calls `paseo plugin remove|add`; it does not touch `config.json`.

Afterwards, `~/.paseo-bm/plugin/` and `~/.paseo-bm/backups/` are read by nothing and you can delete them by hand. Deleting `~/.paseo-bm/home.json` drops the pointer.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Migrated, or there was nothing to migrate (already on npm, or no directory install), or a preview without `--apply` in a terminal |
| `2` | The command, subcommand or flag does not exist in 0.4.0 (`E_COMMAND_RETIRED`) — `install`, `doctor`, `uninstall` and the 0.3.x flags are gone |
| `3` | A precondition failed: Paseo older than 0.9.0, no daemon, no `paseo` CLI |
| `5` | `E_CONFLICT`: the registered `paseo-bm` plugin is not one paseo-bm installed |
| `6` | No terminal and no `--apply` |
| `7` | `E_PLUGIN_LOAD_FAILED`: the npm plugin would not start, and the directory install was put back |

## Troubleshooting

Start at **Settings**: while the plugin runs, it shows the roles and their models, Paseo's agent-tools switch, each provider's sign-in, the skills per agent, `br` and `bv`, and the data folder; each group's line says what is wrong. If the plugin does not load at all, Settings cannot help. Ask Paseo:

```bash
paseo plugin ls
paseo plugin logs paseo-bm
```

**Beads Manager does not appear in Paseo**

- In `paseo plugin ls`, check the plugin's `status` (`running` or `disabled`), not its `enabled` field.
- `paseo plugin logs paseo-bm` shows Paseo's reason.
- Paseo's own **plugins** switch is Paseo's: with plugins off, no plugin code runs at all. Turn it on in Paseo's settings.
- A Paseo older than 0.9.0 refuses the plugin on purpose (it declares `>=0.9.0`). Upgrade Paseo.

**Beads Manager will not open, or the Main cannot create a Worker**

Almost always Paseo's agent-tools switch. While it is off, opening Beads Manager stops with `Paseo's agent tools are off…`, and **Settings → More → Agents** says `Off — no new Beads Manager starts until you allow them` and offers **Allow agent tools…**. A provider's own `paseoTools` setting is not enough: the machine-wide switch grants the tools. Otherwise check that the Worker's provider is signed in and its model still exists in Paseo; the Main reports the exact cause when creation fails.

**`E_SETUP_ROLES_FAILED`** — paseo-bm could not create its three roles. `Paseo reports no available provider`: sign in to one, then press **Try again**. `Paseo lists no model for <provider>`: that provider has no models. A refused patch is Paseo declining the write; `paseo plugin logs paseo-bm` has the detail.

**`E_DATA_HOME_UNAVAILABLE`** — paseo-bm cannot use its data folder, so history and settings are off; **Settings → More → Data** shows why. Usually `PASEO_BM_HOME` is relative or points somewhere refused, or `~/.paseo-bm/home.json` is not valid JSON. paseo-bm deliberately does not fall back to the default: that would split your data in two.

**`E_SETUP_WRITE_FAILED`** — Paseo refused a configuration write, or did not keep it. Retry; if it persists, check `paseo plugin logs paseo-bm`.

**`E_SKILLS_INSTALL_FAILED` or `E_SKILLS_PRESENT`** — `E_SKILLS_PRESENT` means Claude Code and Codex already have every required skill. `…_FAILED` shows the command's exit code and its last lines; run the command yourself to see the whole output. A run past 300 seconds is reported as a timeout.

**`E_TRACE_STORE_UNWRITABLE`** — a store could not be written. Most often a symlink on the data folder's path, which paseo-bm refuses to write through, or a regular file where a directory should be.

**The Worker cannot create or update beads, or a mission page shows no beads** — **Settings → Tools & skills** shows whether `br` and `bv` are on the daemon's `PATH` (which can differ from your terminal's) and installs a missing one; a script install puts the tool in `~/.local/bin`, so add that to the daemon's PATH if the warning says so. A repository without `.beads/issues.jsonl` has no beads to show.

**Migration problems** — see the [exit codes](#exit-codes). Exit `7` means the npm plugin would not load and your directory install was put back; nothing was lost. Read `paseo plugin logs paseo-bm` before trying again.

## Known limits

- **Many rules for the agents are instructions, not code.** "Only do what was asked", the Worker's limits and the Main's limits depend on the model following its role instructions. Code enforces the review cap, one request at a time per mission, who decides each question, the integration card before a push or merge request, the stall steps and the rollover chain's progress guard.
- **The in-turn rollover steer needs a Claude or Codex Worker.** Other providers are checked at each turn end.
- **Stopping a Reviewer falls back to a notice** when `paseo agent stop` fails; the Reviewer then takes one short turn to stop.
- **Only paseo-bm's own messages become chat cards**; use the **Beads in this chat** panel for a chat's beads.
- **Paseo has no uninstall hook**, so removing paseo-bm's configuration is a button you press before removing the plugin.
- Not available yet: report export, remote daemons and Windows support.
