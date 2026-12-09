# dsh-plugins

A **distribution** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh)
plugins: one git repository declares every external plugin this machine uses, pins where each
comes from, and carries the tooling that turns that declaration back into a working setup on a
fresh machine.

Think of it as a package manager whose package list is a git repository: `pluginlists.toml` is the
list, `plugins/` is the install tree (gitignored, rebuilt from the list), and `dsh-plugins-jzdist`
is the only plugin dsh itself needs to know about.

```
        git repository (backed up)                    machine (rebuilt)
  ┌──────────────────────────────────┐        ┌────────────────────────────────────┐
  │ pluginlists.toml                 │        │ ~/.dsh/profiles/<name>/package.json│
  │ src/dsh-plugins-jzdist/          │  sync  │ ~/.dsh/profiles/<name>/            │
  │ plugins/<name>/  (git checkouts) │ ─────▶ │   cordis.patch.yml                 │
  └──────────────────────────────────┘        │ plugins/<name>/   (gitignored)     │
                                              └────────────────────────────────────┘
```

## Why this exists

dsh installs plugins *per profile*: `dsh plugin --profile web add <pkg>` is pnpm inside
`~/.dsh/profiles/web/`. That gives each profile a `package.json`, a lockfile and its own
`node_modules`, and it means:

- **A plugin set is machine state, not source.** Reinstalling an OS or moving to a laptop means
  re-typing a list of `dsh plugin add` commands, and `link:`/`file:` plugins point at absolute
  paths that do not exist on the new machine.
- **A fork is invisible.** Pointing a profile at a local checkout works until you forget which
  checkout, at which commit, with which uncommitted edits.
- **A patch is invisible.** Small in-tree fixes to a third-party plugin live only in a working
  tree somewhere.

This repository makes the plugin set source-controlled: the manifest is the source of truth, the
checkouts are disposable, and a fork or an in-tree patch is an ordinary git commit in an ordinary
repository.

## Quick start

Requirements: Node `^22.19 || >=24`, `dsh`, `git`, `pnpm` ≥ 10.

```sh
# One command on a fresh machine: clone the distribution, install the plugin,
# initialize every declared profile, sync everything.
npx dsh-plugins-jzdist bootstrap git@github.com:rzbdz/dsh-plugins.git

dsh --profile web        # the Web GUI
dsh --profile dsh-tui    # the terminal UI
```

Already have a checkout? From the repository root:

```sh
# Link the distribution plugin into a profile and bring the plugins in.
dsh-jz install --profile web

# Later: fetch upstream changes and re-wire profiles (safe to re-run).
dsh-jz sync
```

`dsh-jz` is the CLI shipped in `src/dsh-plugins-jzdist/bin/dsh-jz.js`; the repository root also has
a `bin/dsh-jz` wrapper so `./bin/dsh-jz` works from a clone.

## Daily commands

| Command | What it does |
| --- | --- |
| `dsh-jz list` | Plugins, profiles, row counts, checkout state |
| `dsh-jz plan` | What `sync` would change; touches nothing |
| `dsh-jz sync` | Clone/fast-forward sources, write profile links and rows |
| `dsh-jz doctor` | Check dsh, git, pnpm, profiles, checkouts |
| `dsh-jz install --profile P` | Make this repository the profile's distribution plugin |
| `dsh-jz bootstrap <url>` | Fresh machine: clone, initialize every declared profile, sync, resolve |
| `dsh-jz pin [id]` | Record each checkout's commit as its `rev` (the manifest is the lockfile) |
| `dsh-jz launch --profile P -- <args>` | Sync if needed, then boot `dsh --profile P` |

Every command accepts `--dry-run`, `--only <id,id>`, `--profile <name>` and `--home <dir>`.

## The manifest

`pluginlists.toml` at the repository root. Top-level `profiles` names what a fresh machine
restores; one `[source]` says where plugins come from; optional `[[repo]]` entries include other
distributions; one `[[plugin]]` per plugin.

```toml
profiles = ["web", "dsh-tui"]   # every profile this distribution restores
```

```toml
[source]
id = "jzdist"
name = "JZ DSH plugin distribution"
url = "git@github.com:rzbdz/dsh-plugins.git"   # default remote for entries without `repo`
default_profiles = ["web"]

[[plugin]]
id = "cnstock-widget"          # stable slug: --only, /jz, diagnostics
package = "dsh-cnstock-widget" # npm name the profile links
kind = "git"                   # git | npm | tarball | zip (tarball/zip: not yet implemented)
repo = "git@github.com:rzbdz/dsh-cnstock-widget.git"
rev = "main"                   # branch, tag or commit
path = "."                     # package directory inside the repository
profiles = ["web"]             # profiles that receive it
rows = [                       # loader entries this plugin introduces
  { id = "dsh-cnstock-widget", name = "file:./lib/entry.js?jz=cnstock-widget" },
]

# A bundle owns a profile of its own and composes its layers.
[[plugin]]
id = "dsh-tui"
package = "@deepseek-harness-tui/dsh-tui"
kind = "git"
repo = "https://github.com/ccch1mneyyy/dsh-TUI.git"
rev = "v0.20.2"
profiles = ["dsh-tui"]
bundle = true
```

Fields:

| Field | Meaning |
| --- | --- |
| `id` | Stable slug. Appears in `--only`, diagnostics and the runtime entry id. |
| `package` | npm package name. The profile gets a `link:` dependency with this name. |
| `name` | Directory under `plugins/` (default: `id`). Two entries may share a checkout slot. |
| `kind` | `git` (clone and fast-forward), `npm` (registry install into `plugins/<name>`). |
| `repo`, `rev`, `path` | Git remote, ref, and package subdirectory. `rev` may be a branch, tag or commit. |
| `version` | Required for `kind = "npm"`. |
| `profiles` | Profiles the plugin is active in. Defaults to `[source].default_profiles`, then `["web"]`. |
| `rows` | Loader entries. Each row needs `id` and `name`; optional `source` (`@self`, `@installed`) and `config`. |
| `bundle` | `true` records the package in `dsh.profile.bundles` instead of writing rows (a package that ships its own `cordis.patch.yml`, such as dsh-TUI). |
| `enabled` | `false` keeps the plugin synced but not mounted. |
| `origin` | Documentation only: where a fork came from. |

A row's `name` has two useful forms:

- `file:./lib/entry.js?jz=my-plugin` — resolved against the plugin's checkout; the query keeps a
  distinct module identity across reinstall/fork. Use this for plugins that export an `apply(ctx)`.
- `my-package` — a bare package name; resolved by the profile's `node_modules` link. Use this for
  plugins that must be imported as packages.

## Forking a plugin

The manifest is a git repository, so a fork is a one-line change:

```toml
[[plugin]]
id = "cnstock-widget"
repo = "git@github.com:rzbdz/dsh-cnstock-widget.git"   # ← your fork
origin = "https://github.com/upstream/dsh-cnstock-widget"
```

Then run `dsh-jz sync`. It retargets the checkout's `origin` and keeps any local commits. From
then on, work inside `plugins/cnstock-widget/` like any repository: edit, commit, push. The
distribution repository records only the remote and ref; the fork's own history holds the work.

## In-tree modification

`plugins/<name>/` is a normal checkout, and the profile links to it. Editing a file there changes
what dsh loads on the next boot — no reinstall step. `sync` never resets a dirty checkout; it
reports it:

```
! cnstock-widget: checkout has uncommitted changes at .../plugins/cnstock-widget; left as-is
```

That is the intended workflow for a temporary patch. For a permanent one, commit it to your fork
(or the upstream project) so the next machine gets it too.

## What is *not* in this repository

The distribution carries plugins, not machine identity. Two files in `~/.dsh` are private and stay
out of git:

| File | Holds |
| --- | --- |
| `~/.dsh/profiles/<name>/cordis.patch.yml` | Model endpoints and UI settings for that profile (the settings editor writes here) |
| `~/.dsh/.credentials.yaml` | The credential store, including `DEEPSEEK_API_KEY` and friends |

Keep them in a private repository or a password manager. On a fresh machine, restore them
*before* the first boot:

```sh
dsh-jz bootstrap git@github.com:rzbdz/dsh-plugins.git
dsh-jz private import ~/path/to/private-dsh-config
```

`dsh-jz private export <dir>` copies them out; `private import` merges them back above the
distribution's managed block. Without this step, plugins work but no model is configured; point
`DEEPSEEK_API_KEY` at an environment variable instead if you prefer.

**Do not pin `llm-*`, `agent-default-model` or `ui-settings-general` in `~/.dsh/cordis.patch.yml`.**
The settings editor refuses to write any field a home-level patch overrides, so the Models page
reports "cannot save" and the UI becomes read-only. Keep those in the profile layer.

## Multiple repositories (federation)

A second distribution — an open-source one, an internal one — is a `[[repo]]` entry:

```toml
[[repo]]
id = "oss"
name = "Open-source plugins"
url = "git@github.com:rzbdz/dsh-plugins-oss.git"   # repository holding another pluginlists.toml
rev = "main"
path = "pluginlists.toml"
```

`dsh-jz sync` clones it under `.repos/oss/`, reads its manifest, and merges its plugins with the
`oss/` prefix (`oss/widget`), so ids stay unique. Included plugins resolve their own repositories
and rows; only their id changes. Nesting is one level deep by design — a distribution that
includes two others is the unit of composition, not a mesh of them.

## How it works with dsh

- A profile links every package and (when the distribution plugin is absent) gets an `- insert:`
  block in `cordis.patch.yml`. The block sits between marker comments; `sync` rewrites only that
  region, so hand-written config around it survives.
- When `dsh-plugins-jzdist` is installed into the profile, it mounts the manifest's rows itself at
  boot through dsh's Loader, and `sync` leaves the static block empty. This is what makes
  "install one plugin and the rest appear" work.
- dsh resolves a plugin's own imports (cordis services, React) through the profile's linked-root
  interceptor, which is why `link:` checkouts work without copying `node_modules`.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `patch: entry "x" not found` | A row was declared as a top-level `- id:` instead of inside `- insert:`. `sync` writes inserts; hand-written rows need an existing bundle row to patch. |
| `patch: name mismatch for "x"` | Two layers declare the same id with different `name`. `sync` shadows pre-existing rows with that id; check the commented block in `cordis.patch.yml`. |
| Plugin not visible after sync | The profile was synced but not resolved: run `dsh-jz install` (which runs `pnpm install`) or `pnpm install` inside the profile. |
| `cannot fast-forward` | The checkout has local commits that diverge from the declared ref. Commit and push, or reset deliberately; `sync` will not. |
| `dsh-jz: refusing to launch with problems` | `launch` refuses to boot over an unresolved problem; run `dsh-jz plan` to see it. |

## Layout

```
pluginlists.toml              the distribution (committed)
src/dsh-plugins-jzdist/       the CLI, the manifest reader, the runtime plugin
  bin/dsh-jz.js               command line
  src/manifest.js             TOML -> plugins/sources/repos
  src/apply.js                plan/sync: git + profile wiring
  src/federation.js           [[repo]] includes
  src/bootstrap.js            fresh-machine flow
  src/index.js                dsh runtime plugin: mounts rows, /jz status
  test/                       node:test suites
plugins/                      machine-local checkouts (gitignored)
.repos/                       included distributions (gitignored)
```

## Development

```sh
node --test src/dsh-plugins-jzdist/test/*.test.js
node src/dsh-plugins-jzdist/bin/dsh-jz.js doctor
```

## License

MIT.
