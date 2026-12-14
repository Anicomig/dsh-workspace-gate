<p align="right">
  <a href="./README.md">简体中文</a> ｜ <b>English</b>
</p>

# dsh-workspace-gate

> Plugins keep loading — but the prompt prefix they don't need is dropped **per workspace**. Tool schemas and prompt sections stop reaching the model.

[![version](https://img.shields.io/github/v/tag/Anicomig/dsh-workspace-gate?label=version&color=blue)](https://github.com/Anicomig/dsh-workspace-gate/tags)
[![npm](https://img.shields.io/npm/v/@anicomig/dsh-workspace-gate?label=npm&color=cb3837)](https://www.npmjs.com/package/@anicomig/dsh-workspace-gate)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-6f42c1)](https://github.com/topics/dsh-plugin)

A plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).

> **Provenance**: this project was originally derived from
> [M1r0er/dsh-workspace-gate](https://github.com/M1r0er/dsh-workspace-gate); thanks to the
> original author M1r0er for the open-source work. Since v0.3.0 it is **independently
> maintained** and no longer tracks upstream releases. This notice is the only attribution.

It moves "should the model see this plugin" from a **global** switch down to the **workspace**.
Every plugin still loads and stays usable, but under the directories you choose, its tool JSON
schemas and system-prompt sections no longer appear in each request. What you save is prompt
input tokens every turn — not plugin load time.

> **This repository is a fork of
> [M1r0er/dsh-workspace-gate](https://github.com/M1r0er/dsh-workspace-gate).** The upstream
> maintainer accepts PRs only, never direct pushes; **versions and releases are published on the
> fork** ([Anicomig/dsh-workspace-gate](https://github.com/Anicomig/dsh-workspace-gate)).
> The fork has released v0.2.0 with the three-state policy; **the latest on npm is still
> upstream's 0.1.1, which has no policy feature** — install from GitHub to get `mode`.

---

## Contents

- [The problem](#the-problem)
- [What it does / does not do](#what-it-does--does-not-do)
- [Features](#features)
- [Interface](#interface)
- [Install](#install)
- [Usage](#usage)
- [How ownership is inferred](#how-ownership-is-inferred)
- [Where data lives](#where-data-lives)
- [Why not really disable plugins](#why-not-really-disable-plugins)
- [Measured numbers](#measured-numbers)
- [Development](#development)
- [Known limits](#known-limits)
- [License](#license)

---

## The problem

DSH's built-in plugin manager offers only a **global** switch: a plugin is either on for every
workspace or off for all of them.

But a plugin's prompt cost is paid **every turn**. As long as it is enabled, its tool JSON
schemas and its system-prompt sections are sent with every request — even in a conversation
that never touches it.

Typical cases:

- you installed a novel-writing plugin but spend 90% of your time writing code;
- you installed a web-search suite but one project must stay completely offline;
- a "student" workspace only needs explanations and mind maps, while a "teacher" workspace only
  needs lesson plans.

**This plugin scopes "visible to the model" to the workspace** — without touching global
switches, restarting, or reloading plugins.

## What it does / does not do

| Does | Does not |
| --- | --- |
| Decide per directory (with subdirectory inheritance) which tools/sections stay out of the prompt | ❌ Install / uninstall / upgrade plugins |
| Group-level switches, expandable down to a single tool or section name | ❌ Change a plugin's global enabled state |
| Group by origin: third-party / custom / official / official optional | ❌ Conjure up a globally disabled plugin (subtract only) |
| Automatic ownership inference + static package scan + manual assignment | ❌ Retro-fit already-open sessions (their prefix is already sent) |
| fail-open: any error behaves as "not configured" | ❌ Touch sandbox / approval policy |

## Features

- **Workspace-level narrowing**: the unit of configuration is a directory; subdirectories inherit
  their nearest configured ancestor (configure `D:\Projects` once and `D:\Projects\api` follows).
- **Three-state policy**: every directory can be "follow global" / "all enabled" / "custom", and
  the global configuration has its own default. Switching policy **never clears** your saved
  selections — `mode` decides behavior, `hidden` is just data.
- **Subtract only**: it uses DSH's weakest narrowing primitive, `ctx.tools.restrict()`, which can
  only remove — never add capabilities.
- **Both visible surfaces**: tool schemas *and* system-prompt sections (the latter via
  same-name empty-section shadowing in agent scope).
- **Grouped by origin**: bundle `availability` tells "shipped with dsh" from "installed by the
  user"; the third-party group is expanded by default, official groups collapsed.
- **Correctable ownership**: every tool/section has an ownership dropdown, so unassigned items can
  be merged into an existing group or a brand-new one.
- **Model-callable**: the `workspace_gate` tool supports `status` / `list` / `set` / `mode` / `global` / `diagnose`.
- **Low noise**: no DOM writes, no host client packages imported, colors only via
  `--dsw-alias-*` theme tokens.
- **Testable**: the core logic lives in `lib/policy.mjs`; 90 test cases run without DSH.

## Interface

The plugin manager page gains a **“By workspace”** tab:

```
Plugins still load; whatever you switch off keeps its tools and prompt sections out of this directory's requests.
Store: ~/.dsh/data/workspace-gate.json                       [Rescan]
Workspaces  (Global)  (default-workspace)  (my-project ●)  (+ Add directory)
C:\work\my-project  · Custom, 1 group off · 1 group off · 9 groups
Policy  ● follow global   ○ all enabled   ● custom
Plugin groups                                             [Filter…]
› third-party  2                                    ≈ 2.7k
   [w] web-search-free   [9 tools][1 section]        ≈2.7k   ›  ●
› custom groups  1
› official  7                                       ≈ 17.8k
› official optional  1
› unassigned  27
```

- the trailing switch = whether that group is visible in this directory;
- `›` expands to individual tools/sections, and the dropdown on the right changes ownership;
- "Global" is the first entry in the workspace list; it sets the default policy for everything;
- the policy row offers three choices (two for the global panel); **the checkboxes grey out
  whenever the mode is not `custom`**, but the saved list is kept and comes back when you switch.
- the header shows the current directory, the current policy, how many groups are off, and roughly
  how many tokens per turn that saves.

## Install

This is a standard DSH bundle (`package.json` declares `dsh.bundle.patch`).
Three ways in, **most recommended first**; all of them end with a **Workspace Plugin Gate** row
in the plugin manager.

> **For the three-state policy (`mode`), install the fork's v0.2.0 from GitHub**:
>
> ```bash
> dsh plugin --profile <your-profile> add github:Anicomig/dsh-workspace-gate#62c5c87b3c5f9c35a00bad29478dcce67093fd4f
> ```
>
> > ⚠️ **Use the full 40-character commit in the install spec, not the tag**: DSH's
> > `pinnedGitOrigin()` only accepts a full commit (`FULL_COMMIT = /^[0-9a-f]{40}$/i`); a tag is
> > rejected as `invalid-spec` and the bundle can then **never update itself**. For the current
> > release:
> >
> > ```bash
> > dsh plugin --profile <your-profile> add github:Anicomig/dsh-workspace-gate#62c5c87b3c5f9c35a00bad29478dcce67093fd4f
> > ```
>
> **`dsh-workspace-gate@0.1.1` on npm is the upstream release and is unrelated to this repository.**
> Since v0.3.0 this project publishes independently as `@anicomig/dsh-workspace-gate`
> (the unscoped name belongs to the upstream maintainer).

> **Requirement**: `engines.dsh = >=0.3.0-rc.1 <0.4.0-0`. **v0.3.0 drops DSH 0.2.x support** —
> 0.3.0 removed `ctx.tools.schemas()`, so the tool inventory now comes from
> `systemPrompt.assemble()`; the two lines are not compatible. Runtimes outside this range are
> **refused at install time** by the plugin manager instead of failing later at runtime.

### Option 1 · Let the agent install it (easiest, recommended for newcomers)

Open a new session and send:

> Please install this DSH plugin: `github:Anicomig/dsh-workspace-gate#62c5c87b3c5f9c35a00bad29478dcce67093fd4f`

The agent calls `plugin_manager`, which does the whole chain — pnpm install → select the bundle →
activate — and reports `application: applied`. Refresh the page afterwards.

- Prerequisite: the session's preset enables the `plugin_manager` tool. DSH enables it in
  **Creator** mode only by default; other presets keep it disabled. If the agent says the tool is
  missing, switch to Creator, or use option 2.
- Installing host code is a high-privilege action and prompts for a one-off approval.

### Option 2 · Install from the Web plugin page (no terminal)

1. Open the **Plugins** page in DSH;
2. Use its install entry and put `github:Anicomig/dsh-workspace-gate#62c5c87b3c5f9c35a00bad29478dcce67093fd4f` in the spec
   (an absolute path to a local clone works too);
3. If “Allow these scripts and retry” appears, approve and retry;
4. Once `@anicomig/dsh-workspace-gate` shows up in the list, refresh the page;
5. Make sure the **Workspace Plugin Gate** row is **on**.

### Option 3 · Command line (for people who know what they are doing)

```bash
# A. dsh CLI (when the profile is not Desktop)
dsh plugin --profile <your-profile> add github:Anicomig/dsh-workspace-gate#62c5c87b3c5f9c35a00bad29478dcce67093fd4f

# B. pnpm straight from the profile directory
cd ~/.dsh/profiles/<your-profile>
pnpm add github:Anicomig/dsh-workspace-gate#62c5c87b3c5f9c35a00bad29478dcce67093fd4f

# C. local checkout (development / debugging)
git clone https://github.com/Anicomig/dsh-workspace-gate.git
pnpm add link:<absolute path of the clone>
```

> **`--profile <name>` selects which profile directory is modified**: `--profile web` edits
> `~/.dsh/profiles/web`, while the **desktop app runs the `desktop` profile** — installing into
> `web` is invisible in the desktop window, because the two profiles keep independent
> dependencies and `dsh.profile.bundles`. To install into the desktop app, use its own plugin page
> (the npm CLI refuses to manage `desktop`).

> ⚠️ **pnpm only installs the dependency; it does not add the package to
> `dsh.profile.bundles`.** Without that step the plugin never loads. Do one of:
>
> - open the Web plugin page and switch the `@anicomig/dsh-workspace-gate` bundle **on**; or
> - append `"@anicomig/dsh-workspace-gate"` to the `dsh.profile.bundles` array in
>   `~/.dsh/profiles/<profile>/package.json` (the **package name**, not `dsh.id`).
>
> Then restart DSH (when HMR is off) so the bundle loads.

Afterwards: **turning off that row in the plugin manager disables the gate entirely** and
behaviour returns to stock (fail-open).

### Common pitfalls

| Symptom | Cause / fix |
| --- | --- |
| No row appears after installing | The bundle is not selected — add it to `dsh.profile.bundles` (see option 3) |
| `already-installed` | The same spec is installed already; Remove it in the plugin page, then install |
| Desktop says the CLI refuses management | The Desktop profile is Electron-owned; the npm CLI will not manage it — use the Web plugin page |
| Install stuck on build scripts | pnpm 11 blocks install scripts by default; approve in the dialog and retry |
| Want it searchable in the marketplace | The repo carries the `dsh-plugin` topic, but marketplace presence needs an awesome-dsh-plugin index entry (a PR) |

## Usage

### For humans

Plugin manager → “By workspace” → pick a directory → switch off the groups you don't need →
Save. Applies to **new sessions**.

### For the model

```text
workspace_gate(action:"status")                          # which sessions hit which directory, what was hidden
workspace_gate(action:"list")                            # gateable plugins → tool/section names
workspace_gate(action:"set", dir:"D:\\Projects\\api",
                hide:["plugin:r18-novel"])               # changes the list only, not the policy
workspace_gate(action:"set", dir:"D:\\Projects",
                show:["tool:read"])                      # remove from the hidden list
workspace_gate(action:"mode", dir:"D:\\Projects\\api",
               mode:"custom")                            # change policy: follow / all / custom
workspace_gate(action:"global")                          # read the global policy (no args = read-only)
workspace_gate(action:"global", mode:"custom",
               hide:["plugin:r18-novel"])                # set the global policy
workspace_gate(action:"global", clear:true)              # delete the global section (explicit)
```

> **`set` and `mode` are not the same thing.** In v2 `mode` is the only field that decides
> behavior; `hidden` is just data:
>
> - On a directory that **already exists**, `action:"set"` **changes the list and leaves `mode`
>   alone**. On a directory whose mode is `all`, the list is written but **nothing is hidden** —
>   the `effective` count in the response says how many actually apply; a 0 means no effect.
> - On a **never-configured directory**, `set` defaults `mode` to `custom` (otherwise the list you
>   wrote would never take effect).
> - To make an existing directory's list take effect, use `action:"mode"` to switch to `custom`.
>
> Likewise `action:"global"` with no arguments is **read-only** (it never deletes); removing the
> global section requires an explicit `clear:true`.

> The tool does not use `deferLoading`: measured, that made it **invisible to sub-sessions**, so
> the model could never call it. Paying ~300 tokens of schema is the cheaper mistake.

Two equivalent forms (`dir` must be absolute; subdirectories inherit):

- hide a whole group: `plugin:<group id>`
- hide a single item: `tool:<name>` / `section:<name>`

## How ownership is inferred

DSH's runtime **does not record** which plugin registered a tool (`tools.register()` keys by name
only), so "tick a plugin" has to be inferred. This plugin tries, strongest first:

| # | Method | How | Confidence |
| --- | --- | --- | --- |
| 1 | Section namespace | `r18-novel:protocol` → `r18-novel`, compared after normalizing ids/package names | High (convention) |
| 2 | Tool name prefix | tool-name tokens must be a **leading match** with the plugin id **or package name** tokens | Medium-high |
| 3 | Static package scan | read `name: 'x'` definition sites in the package entry (recursively for third-party), intersect with unassigned tool names, **adopt only unambiguous hits** | High enough |
| 4 | Manual assignment | set in the UI, overrides everything above | Highest |

The scan exists for cases like `dsh-free-search`: its profile row id is `web-search-free`, while
the tools it registers (`platform_search`, `video_search`, `weather`, …) contain no package name
at all — prefix matching recovered 1 of 9, the scan recovers all 9.

**Hard boundary**: official built-in packages live inside `app.asar`, so there is no directory to
scan; tools registered dynamically at runtime have no package either. They stay in “unassigned”
until you classify them by hand.

## Where data lives

`<profile>/data/workspace-gate.json` (on this machine: `~/.dsh/data/workspace-gate.json`)

```json
{
  "version": 2,
  "global": { "mode": "custom", "hidden": ["plugin:mnemon"] },
  "workspaces": {
    "d:/projects/api": { "mode": "custom", "hidden": ["plugin:r18-novel", "tool:free_search_news"] },
    "d:/open": { "mode": "all" }
  },
  "assignments": {
    "tool:read": "file tools"
  }
}
```

- `global` — the **global policy**. Absent means everything visible; `mode` is `all` or `custom`;
- `workspaces` — the **per-workspace** policy; keys are normalized directories (lowercase,
  `/`-separated) and subdirectories inherit the nearest ancestor;
- `assignments` — **global** manual ownership; it beats inference and only changes grouping, not
  visibility;
- a corrupt or unreadable file degrades to an empty configuration (everything visible) — the gate
  never breaks a session. A single malformed field drops only that entry, not the rest.

### Policy (mode)

Each workspace is in one of three states:

| State | Meaning |
|---|---|
| `follow` | use the global policy |
| `all` | hide nothing in this directory |
| `custom` | use this directory's own `hidden` list |

Resolution order (longest ancestor prefix wins):

```
workspace custom  >  workspace all  >  global custom  >  everything visible
```

The global configuration has a policy of its own: `all` (everything visible, the **default** — a
file without a `global` field lets everything through) or `custom` (use `global.hidden`).

> **Two cases of `follow` must be told apart.** A subdirectory that **explicitly** says
> `mode:"follow"` leaves its parent and takes the global list. A subdirectory with **no entry at
> all** is matched to its parent's entry by the longest ancestor prefix, so it follows the parent's
> `custom` list. The UI labels them differently: "Inherited from global" vs "Inherited from parent
> workspace".

**Switching policy never clears your saved selections.** `mode` is the only field that decides
behavior; `hidden` is just data. Setting `mode` to `all` keeps the list on disk, and switching back
to `custom` brings it into effect again. The checkboxes grey out while the mode is not `custom`,
but nothing is lost.

### Upgrading from v1

An old file's `overrides` are read as `workspaces[dir] = { mode: "custom", hidden: [...] }` and
written back as v2 on the next save. **No manual migration, and no configuration is lost.**

## Why not really disable plugins

Three hard reasons:

1. **It is global state.** A profile's `disabled` is per profile, not per workspace; two
   workspaces wanting different states means rewriting the file back and forth.
2. **Rewriting means reactivating.** That triggers Loader reloads, and two open workspaces fight
   each other.
3. **It doesn't save tokens anyway.** Real disabling saves memory and startup time; tokens depend
   on what is in the prompt. The gate removes exactly the model-side payload, independent of how
   many workspaces exist.

## Measured numbers

DSH 0.2.0-rc.2, desktop profile:

| Fact | Value |
| --- | --- |
| Globally visible tools (`tools.schemas(undefined)`) | 19 |
| Union across 4 preset scopes | 53 |
| Tools visible to one concrete session | 52–59 |
| Prompt sections (same union approach) | 20 |
| Plugin rows | 204 |

Two things learned the hard way:

1. **The global view is missing 34+ tools** — most standard tools are registered by the agent
   preset in its own scope; the inventory must union
   `agentPresets.acquireScope(id)` across presets.
2. `systemPrompt.assemble()` is **async**; without `await` you get an empty object.

Verification record (hiding `tool:read` and `section:free-search:engines` for one directory, then
opening a new sub-session):

```text
bound = { cwd: "D:\\DSH Workspace", key: "d:/dsh workspace",
          deny: ["weather"], sections: ["free-search:engines"], skipped: [] }
weather             in agentTools    : no
free-search:engines in agentSections : no
```

`skipped: []` means both names were accepted — including the preset-scoped tool, i.e.
`restrict` works on the *inherited* surface (global + ancestor layers), not only on global
registrations.

## Development

```bash
npm run check   # node --check on the three entry points
npm test        # 90 test cases (pure logic, no DSH needed)
```

```
index.js              Host half: per-agent binding, workspace_gate tool, HTTP routes
client.js             Client half: the "By workspace" tab
lib/policy.mjs        Pure logic: directory matching, ownership, spec expansion, store shaping
lib/client-view.mjs   A copy of the client-side policy logic (the browser cannot read sibling
                       files, so it is kept in sync by hand)
tests/*.test.mjs      8 files, 90 cases, split by topic (policy / routes / bind / client …)
cordis.patch.yml      Bundle row declaration
locale/{zh,en}.json   Plugin manager title and description (the UI copy lives in the zh/en
                       dictionaries at the top of client.js)
icon.svg              Icon
```

The Host↔Client channel is an **HTTP route this plugin registers itself**
(`/workspace-gate/state|apply|mode|global|assign|refresh`): a third-party Host service cannot grow its own
remote namespace out of thin air, and `webServer.register()` is the public seam the host offers.

> In the DSH sandbox, tests need two adjustments or they fail with `spawn EPERM`:
> `node --test --test-isolation=none "tests/*.test.mjs"`, and `TEMP`/`TMP` pointing at a directory
> inside the workspace (`mkdtempSync(tmpdir())` hits the same EPERM under the user profile).

## Known limits

1. **New sessions only** — an open session's prefix is already sent; no retro-fitting.
2. **Subtract only** — a globally disabled plugin cannot be conjured back.
3. **Ownership is inferred** — tools inside `app.asar` and dynamically registered tools need
   manual classification.
4. **`restrict` only covers the inherited surface** — the rare tools registered in an agent's own
   layer end up in `skipped`.
5. **Collapse state is not persisted** — a refresh returns to the default expansion policy.
6. **Editing the config file by hand does nothing** — a running instance keeps the store in memory;
   changes to `workspace-gate.json` must go through the HTTP routes
   (`POST /apply|/mode|/global|/assign`), which update both memory and disk.
7. **`section:` covers prompt sections only** — a skill is not a prompt section, so
   `section:<skill name>` never takes effect.

## License

[MIT](LICENSE) © 2026 M1r0er

---

<sub>This repository carries the `dsh-plugin` topic so it can be discovered by the DSH plugin index/marketplace.</sub>
