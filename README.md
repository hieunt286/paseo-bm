# paseo-bm — Beads Management for Paseo

paseo-bm adds a focused agent team and a dashboard to [Paseo](https://paseo.sh), organised by **mission**: one goal you name, across every repository it needs. Each mission has a **Main** — a Beads Manager that briefs a Worker in the right repository for each request, keeps what is in flight and asks you only what is yours to decide. A Worker implements and proves each change, and a Reviewer checks Medium and Large work.

Visit the [paseo-bm website](https://paseo-bm.erai.pro/) for a guided overview of the plugin.

```
           your goal               a brief                    a review batch
   You ───────────────▶ Main ─────────────────▶ Worker ──────────────────────▶ Reviewer
    ▲            (one per mission)    (one per request, in its       (Medium and Large work)
    │                   │              repository and worktree)
    │                   │                         │
    └────── Inbox ◀─────┴─────────────────────────┘
      questions the mission's switch leaves to you, push and merge requests, alerts
```

## What you get

- **Missions** — every mission with its Main, repositories and done criteria; a mission's page lists its requests, each repository's beads, what is in flight and whom it waits on, the Main's history, contracts, journal, plan and project memory.
- **Inbox** — decisions and alerts that need you: Workers' questions, the Main's own questions, push and merge requests, work for another mission, stuck work.
- **Settings** — coordination (the rollover size, the supervised line, archiving finished agents), Tools & skills, each role's model and fallback, data, updates and release notes.
- **Three roles** — the Main (Beads Manager), Worker and Reviewer.

Small changes stay lightweight; work that changes contracts, data or safety boundaries gets documentation, Beads and independent review. A mission runs one request at a time, in its own worktree and branch of each repository, unless you ask for parallel work. Each mission has one switch for who answers its Workers' questions — you, or the Main for technical questions (the default), or the Main for technical and effect questions — and a push or merge request is always yours.

## Install and start

Requires **Paseo 0.9.0 or newer** on macOS or Linux.

```bash
paseo plugin add npm:paseo-bm-plugin
```

Open **Beads Manager** in Paseo. The first open creates the three `bm-*` roles with an available provider and model. Then press three buttons in **Settings**:

1. **More → Agents → Allow agent tools…** — lets the Main create Workers.
2. **Tools & skills → Install skills…** — installs the workflow skills the Worker follows, from [cuongntr/agent-skills](https://github.com/cuongntr/agent-skills), another author's repository.
3. **Tools & skills → Command-line tools → Install `br…` / `bv…`** — if either beads tool is missing.

Then, in **Missions**, choose **New mission**: a name, a short code, a goal and its repositories. Its Main opens in the mission's own workspace; tell it the outcome you want.

## Updates and release notes

Settings checks `paseo-bm-plugin` on npm once per local day. When a newer release exists, choose **Update now**, review the confirmation, and update without leaving Paseo. You can still use:

```bash
paseo plugin update paseo-bm
```

The changelog is authored once in [`docs/releases/`](docs/releases/) and used for GitHub Releases, tagged source links and the release-note view inside the plugin.

## Important safety notes

- Paseo plugins run without a sandbox; paseo-bm has the daemon's machine access.
- **Allow agent tools** is a machine-wide Paseo switch, not limited to paseo-bm agents.
- Workers run without interactive permission prompts. Their instructions prohibit pushes, publishes, destructive actions, secret reads and work outside the request without your yes; a Worker pushes its mission branch only after your yes on the integration card. Review the diff before you merge.
- **Install skills** runs the third-party `skills` CLI, which downloads another author's project.

Read [GUIDE.md](GUIDE.md#before-you-install-read-these-warnings) for the full data, permission and troubleshooting reference.

## Remove

First open **Settings → More → Data** and choose **Remove paseo-bm's settings…**. Then run:

```bash
paseo plugin remove paseo-bm
```

The Settings action removes the `bm-*` configuration and restores the agent-tools switch where applicable; Paseo has no uninstall hook that can do this automatically.

## Older directory installs

If you originally installed paseo-bm with the retired `npx` installer, follow the short [migration guide](GUIDE.md#coming-from-the-npx-install). The one-time command is `npx paseo-bm@0.4.0`; the historical source remains at the [`v0.4.0` tag](https://github.com/hieunt286/paseo-bm/tree/v0.4.0).

## Learn more

- [Plugin website and guided tour](https://paseo-bm.erai.pro/)
- [Full guide](GUIDE.md)
- [Release notes](docs/releases/)
- [Product and technical documentation](docs/README.md)

MIT licensed.
