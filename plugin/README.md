# paseo-bm-plugin — Beads Management for Paseo

paseo-bm is a small agent team and dashboard for [Paseo](https://paseo.sh), organised by **mission**: one goal you name, across every repository it needs. Each mission's **Main** (a Beads Manager) gives each change to a Worker in the right repository, links Workers that must agree, keeps what is in flight and asks you only what is yours to decide; a Reviewer checks Medium and Large work.

Visit the [paseo-bm website](https://paseo-bm.erai.pro/) for a guided overview of the plugin.

![The Inbox: decisions and alerts by project](images/01-inbox.jpg)

## What is included

Three screens:

- **Inbox** for decisions and alerts that need you.
- **Missions** with each mission's Main, repositories, done criteria, requests, each repository's beads, what is in flight and the Main's history.
- **Settings** for coordination, Tools & skills (workflow skills, agent tools, `br` and `bv`), each role's model and fallback, data, updates and release notes.

A **Mission-List** project in Paseo holds one workspace per mission. Three roles: the Main (Beads Manager), Worker and Reviewer.

## Install and start

Requires **Paseo 0.9.0 or newer** on macOS or Linux.

```bash
paseo plugin add npm:paseo-bm-plugin
```

Open **Beads Manager**. The first open creates the three `bm-*` role profiles with an available provider/model. Then:

1. Choose **Allow agent tools** in **Settings → More → Agents**.
2. Choose **Install skills** and install `br` / `bv` in **Settings → Tools & skills** when shown.
3. In **Missions**, choose **New mission**: a name, a short code, a goal and its repositories. Its Main opens in the mission's own workspace.
4. Tell the Main the outcome you want; it gives each change to a Worker in the right repository.

## Update and see what changed

Settings shows the installed/latest version and release notes. When an update is available, choose **Update now** and confirm it, or run:

```bash
paseo plugin update paseo-bm
```

Every version links to its release-note source in the repository. The same file is used for GitHub Releases and the in-plugin changelog.

## Before you install

- Paseo plugins run **without a sandbox** and have the daemon's machine access.
- **Allow agent tools** is a machine-wide Paseo switch, not limited to paseo-bm.
- Workers run without interactive permission prompts. Review the diff before committing.
- **Install skills** runs the third-party [`skills` CLI](https://github.com/cuongntr/agent-skills), which downloads another author's project.

See the [full safety and data guide](https://github.com/hieunt286/paseo-bm/blob/main/GUIDE.md#before-you-install-read-these-warnings).

## Remove

Open **Settings → More → Data**, choose **Remove paseo-bm's settings…**, then run:

```bash
paseo plugin remove paseo-bm
```

Paseo has no plugin-removal hook, so skipping the Settings action leaves the `bm-*` configuration behind.

## If you installed paseo-bm with `npx paseo-bm` before

That is a directory install. If Paseo reports:

```text
Plugin ID "paseo-bm" is already configured; choose another ID with --id
```

Do **not** choose another id. Follow the [migration guide](https://github.com/hieunt286/paseo-bm/blob/main/GUIDE.md#coming-from-the-npx-install) and run the one-time command `npx paseo-bm@0.4.0`.

## Links

- [Plugin website and guided tour](https://paseo-bm.erai.pro/)
- [Full guide](https://github.com/hieunt286/paseo-bm/blob/main/GUIDE.md)
- [Release notes](https://github.com/hieunt286/paseo-bm/tree/main/docs/releases)
- Troubleshooting: `paseo plugin ls` and `paseo plugin logs paseo-bm`

MIT licensed. See [LICENSE](LICENSE).
