#!/usr/bin/env node
/**
 * `dsh-jz` — the command line for the dsh-plugins-jzdist distribution.
 *
 * Commands
 *   list                  what the manifest declares, and each plugin's state
 *   plan                  what sync would change (read-only)
 *   sync                  clone/update sources and wire them into profiles
 *   init <dir>            scaffold a new distribution manifest
 *   add                   print the manifest entry to paste for a new plugin
 *   doctor                check dsh, pnpm, git, the profiles and every checkout
 *   install               make this tool the profile's distribution plugin
 *   launch                sync if needed, then boot `dsh --profile <profile>`
 *
 * Every command is safe to run twice. `sync` never rewrites a checkout that
 * has local work; it reports it instead.
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Distribution, MANIFEST_NAME, describePlugin } from '../src/manifest.js'
import { appendPatchBlock, apply, dshVersion, dshProfilesDir, hasCommand, machinePluginsDir, mergePrivatePatch, plan, renderPlan } from '../src/apply.js'
import { loadFederation } from '../src/federation.js'
import { bootstrap } from '../src/bootstrap.js'

const here = dirname(fileURLToPath(import.meta.url))
export const SELF_PACKAGE_DIR = resolve(here, '..')
/** The distribution root containing this package: `<root>/src/dsh-plugins-jzdist`. */
export const SELF_DIST_ROOT = resolve(SELF_PACKAGE_DIR, '..', '..')

/** Find the distribution root: `--home`, `$DSH_JZ_HOME`, then the nearest manifest above cwd. */
export function findHome(explicit) {
  if (explicit !== undefined) return resolve(explicit)
  if (process.env.DSH_JZ_HOME !== undefined && process.env.DSH_JZ_HOME.trim() !== '') return resolve(process.env.DSH_JZ_HOME.trim())
  let dir = process.cwd()
  for (;;) {
    if (existsSync(join(dir, MANIFEST_NAME))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return resolve(process.cwd())
}

const HELP = `dsh-jz ${packageVersion()} — dsh-plugins-jzdist

Usage: dsh-jz <command> [options]

Commands:
  list                    Show manifest plugins, kinds and checkout state
  plan                    Show what sync would change (read-only)
  sync                    Clone/update sources, then wire them into profiles
  bootstrap <url>         Fresh machine: clone <url>, install this plugin, sync
  init [dir]              Scaffold a manifest (+ .gitignore, plugins/) in dir
  add <name>              Print a [[plugin]] entry to paste into the manifest
  pin [id...]             Record each checkout's current commit as its rev
  private export <dir>    Copy the machine-local DSH config and credentials out
  private import <dir>    Restore them (run before the first profile boot)
  doctor                  Check dsh, pnpm, git, profiles and every checkout
  install [--profile P]   Add this distribution as a plugin of profile P
  launch [--profile P]    sync, then boot the profile (extra args pass through)

Options:
  --home <dir>            Distribution root (default: find ${MANIFEST_NAME} upward)
  --profile <name>        Restrict to one profile
  --only <id,id>          Restrict to the listed plugin ids
  --dry-run               Report without writing
  -h, --help              This help
`

function packageVersion() {
  try {
    return JSON.parse(readFileSync(join(SELF_PACKAGE_DIR, 'package.json'), 'utf8')).version
  } catch {
    return '0.0.0'
  }
}

/** Parse argv into a command plus flags and positionals. */
function parseArgs(argv) {
  const flags = { home: undefined, profile: undefined, only: undefined, dryRun: false, passthrough: [] }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') { flags.passthrough = argv.slice(i + 1); break }
    if (arg === '--dry-run') { flags.dryRun = true; continue }
    if (arg === '--home') { flags.home = argv[++i]; continue }
    if (arg.startsWith('--home=')) { flags.home = arg.slice('--home='.length); continue }
    if (arg === '--profile') { flags.profile = argv[++i]; continue }
    if (arg.startsWith('--profile=')) { flags.profile = arg.slice('--profile='.length); continue }
    if (arg === '--only') { flags.only = argv[++i]; continue }
    if (arg.startsWith('--only=')) { flags.only = arg.slice('--only='.length); continue }
    if (arg === '-h' || arg === '--help') { flags.help = true; continue }
    positional.push(arg)
  }
  return { command: positional[0], args: positional.slice(1), flags }
}

function loadDistribution(flags, options = {}) {
  const home = findHome(flags.home)
  const base = Distribution.load(home)
  if (base.repos.length === 0) return base
  const merged = loadFederation(home, { fetch: options.fetch === true && flags.dryRun !== true, log: options.log })
  for (const problem of merged.problems) process.stderr.write(`! ${problem}\n`)
  if (merged.repos.length > 0) {
    process.stderr.write(`included: ${merged.repos.map((repo) => `${repo.id} (${repo.added} plugin(s))`).join(', ')}\n`)
  }
  return merged.distribution
}

function onlyIds(flags) {
  return flags.only === undefined ? undefined : flags.only.split(',').map((id) => id.trim()).filter(Boolean)
}

function main(argv) {
  const { command, args, flags } = parseArgs(argv)
  // The distribution lives in this package's repository; running from any
  // other directory (a service, a scheduler, a wrapper script) must still
  // find its manifest.
  flags.home ??= SELF_DIST_ROOT
  if (flags.home !== undefined) process.env.DSH_JZ_HOME ??= flags.home
  if (command === undefined || flags.help === true || command === 'help') {
    process.stdout.write(HELP)
    return 0
  }
  switch (command) {
    case 'list': return cmdList(flags)
    case 'plan': return cmdPlan(flags)
    case 'sync': return cmdSync(flags)
    case 'bootstrap': return cmdBootstrap(args, flags)
    case 'init': return cmdInit(args, flags)
    case 'add': return cmdAdd(args, flags)
    case 'pin': return cmdPin(args, flags)
    case 'private': return cmdPrivate(args, flags)
    case 'doctor': return cmdDoctor(flags)
    case 'install': return cmdInstall(flags)
    case 'launch': return cmdLaunch(flags)
    default:
      process.stderr.write(`dsh-jz: unknown command "${command}"\n\n${HELP}`)
      return 2
  }
}

function cmdList(flags) {
  const distribution = loadDistribution(flags)
  const pluginsDir = machinePluginsDir(distribution)
  const only = onlyIds(flags)
  process.stdout.write(`distribution ${distribution.source.id} (${distribution.source.name})\n`)
  process.stdout.write(`  manifest  ${join(distribution.root, MANIFEST_NAME)}\n`)
  process.stdout.write(`  plugins   ${pluginsDir}\n\n`)
  for (const plugin of distribution.plugins) {
    if (only !== undefined && !only.includes(plugin.id)) continue
    const dir = plugin.kind === 'git' ? join(pluginsDir, plugin.name) : join(pluginsDir, plugin.name)
    const present = existsSync(join(dir, 'package.json')) || existsSync(join(dir, '.git'))
    const state = present ? checkoutSummary(dir, plugin) : 'not synced'
    const rows = plugin.rows.length === 0 ? (plugin.bundle ? 'bundle' : 'no rows') : `${plugin.rows.length} row(s)`
    process.stdout.write(`${present ? '●' : '○'} ${plugin.id.padEnd(24)} ${plugin.profiles.join(',').padEnd(10)} ${rows.padEnd(10)} ${state}\n`)
    process.stdout.write(`    ${describePlugin(plugin)}\n`)
    if (plugin.enabled === false) process.stdout.write('    disabled (synced, not mounted)\n')
  }
  return 0
}

function checkoutSummary(dir, plugin) {
  if (plugin.kind !== 'git' || !existsSync(join(dir, '.git'))) return 'present'
  const head = gitOut(dir, ['rev-parse', '--short', 'HEAD']) || '?'
  const dirty = gitOut(dir, ['status', '--porcelain']) !== ''
  return `${head}${dirty ? ' +dirty' : ''}`
}

function gitOut(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : ''
}

function cmdPlan(flags) {
  const distribution = loadDistribution(flags, { fetch: false })
  const planned = plan(distribution, { only: onlyIds(flags), profile: flags.profile })
  process.stdout.write(`${renderPlan(distribution, planned)}\n`)
  return planned.problems.length === 0 ? 0 : 1
}

function cmdSync(flags) {
  const distribution = loadDistribution(flags, { fetch: true, log: (line) => process.stdout.write(`${line}\n`) })
  const planned = plan(distribution, { only: onlyIds(flags), profile: flags.profile })
  process.stdout.write(`${renderPlan(distribution, planned)}\n\n`)
  const result = apply(distribution, planned, { dryRun: flags.dryRun })
  process.stdout.write(`\n${flags.dryRun ? 'dry run: nothing written' : 'done'}: ${result.changed.length} change(s), ${result.skipped.length} skipped\n`)
  for (const problem of result.problems) process.stderr.write(`! ${problem}\n`)
  return result.problems.length === 0 ? 0 : 1
}

function cmdInit(args, flags) {
  const dir = resolve(flags.home ?? args[0] ?? process.cwd())
  if (existsSync(join(dir, MANIFEST_NAME))) {
    process.stderr.write(`dsh-jz: ${join(dir, MANIFEST_NAME)} already exists\n`)
    return 1
  }
  mkdirSync(join(dir, 'plugins'), { recursive: true })
  writeFileSync(join(dir, MANIFEST_NAME), INIT_MANIFEST)
  writeFileSync(join(dir, '.gitignore'), INIT_GITIGNORE)
  process.stdout.write(`initialized ${dir}\n  ${MANIFEST_NAME}\n  .gitignore\n  plugins/\n`)
  return 0
}

const INIT_MANIFEST = `# dsh-plugins distribution manifest.
#
# A source is where plugin repositories are found; the plugins below are what
# \`dsh-jz sync\` installs. Checkouts land in ./plugins/<name>/ (gitignored), so
# only this file and the wiring it implies are ever committed.

[source]
id = "default"
name = "My plugin distribution"
url = "git@github.com:you/dsh-plugins.git"

# ---- one entry per plugin -------------------------------------------------
#
# [[plugin]]
# id = "example"                      # stable slug, used by --only and /jz
# package = "dsh-example"             # npm name the profile links
# kind = "git"                        # git | npm | tarball | zip
# repo = "git@github.com:you/dsh-example.git"
# rev = "main"                        # branch, tag or commit
# path = "."                          # package directory inside the repo
# profiles = ["web"]                  # profiles this plugin is active in
# rows = [
#   { id = "dsh-example", name = "file:./lib/entry.js?jz=example" },
# ]
`

const INIT_GITIGNORE = `# Machine-local checkouts: reproduced by \`dsh-jz sync\`, never committed.
plugins/
node_modules/
.DS_Store
*.log
`

function cmdAdd(args, flags) {
  const name = args[0]
  if (name === undefined) {
    process.stderr.write('usage: dsh-jz add <name> [--repo <url>]\n')
    return 2
  }
  const dist = existsSync(join(findHome(flags.home), MANIFEST_NAME)) ? loadDistribution(flags) : undefined
  const id = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
  process.stdout.write(`# paste into ${dist === undefined ? MANIFEST_NAME : join(dist.root, MANIFEST_NAME)} and edit:\n`)
  process.stdout.write(`
[[plugin]]
id = "${id}"
package = "${name}"
kind = "git"
repo = "git@github.com:you/${name}.git"
rev = "main"
path = "."
profiles = ["web"]
rows = [
  { id = "${name}", name = "${name}" },
]
`)
  return 0
}

/**
 * Write the checked-out commit of each git plugin back into the manifest.
 *
 * The manifest is the distribution's lockfile: a branch name moves, a commit
 * does not. Pin after upgrading a plugin, commit the manifest, and every
 * machine restores that exact tree.
 */
function cmdPin(args, flags) {
  const distribution = loadDistribution(flags)
  const manifestPath = join(distribution.root, MANIFEST_NAME)
  let text = readFileSync(manifestPath, 'utf8')
  const only = args.length > 0 ? args : onlyIds(flags)
  const pinned = []
  for (const plugin of distribution.plugins) {
    if (plugin.kind !== 'git') continue
    if (only !== undefined && !only.includes(plugin.id)) continue
    const dir = join(machinePluginsDir(distribution), plugin.name)
    if (!existsSync(join(dir, '.git'))) { process.stderr.write(`! ${plugin.id}: not synced\n`); continue }
    const head = gitOut(dir, ['rev-parse', 'HEAD'])
    if (head === '') { process.stderr.write(`! ${plugin.id}: cannot read HEAD\n`); continue }
    const pattern = new RegExp(`(\\[\\[plugin\\]\\][^\\[]*?id = "${plugin.id}"[\\s\\S]*?rev = )"[^"]*"`)
    const next = text.replace(pattern, `$1"${head}"`)
    if (next === text) {
      process.stderr.write(`! ${plugin.id}: no rev line to pin in ${MANIFEST_NAME}\n`)
      continue
    }
    text = next
    pinned.push(`${plugin.id} -> ${head.slice(0, 12)}`)
  }
  if (pinned.length > 0 && flags.dryRun !== true) writeFileSync(manifestPath, text)
  for (const line of pinned) process.stdout.write(`${flags.dryRun ? '~' : '+'} ${line}\n`)
  return pinned.length > 0 ? 0 : 1
}

/**
 * Machine-local DSH state that is deliberately *not* in this distribution:
 * the home-level patch layer (API endpoints, model rosters) and the
 * credential store. Both are private; keep them in a private repository or a
 * password manager and restore them before the first boot on a new machine.
 */
const PRIVATE_FILES = ['cordis.patch.yml', '.credentials.yaml']
/** The profile patch layer stores the rows `private export` writes out. */
const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

function cmdPrivate(args, flags) {
  const action = args[0]
  const dir = args[1]
  if (action !== 'export' && action !== 'import' || dir === undefined) {
    process.stderr.write('usage: dsh-jz private export|import <dir>\n')
    return 2
  }
  const home = dshHome()
  const target = resolve(dir)
  const results = []
  for (const name of PRIVATE_FILES) {
    if (name === 'cordis.patch.yml' && action === 'import') {
      // Model/UI settings must live in a *profile* layer: the settings editor
      // refuses to write a field that a home-level patch overrides. The saved
      // layer is merged into the profile that boots the GUI, above the
      // distribution's managed block.
      const profile = flags.profile ?? process.env.DSH_JZ_PROFILE ?? 'web'
      const from = join(target, name)
      const to = join(home, 'profiles', profile, PROFILE_PATCH_FILENAME)
      if (!existsSync(from)) { results.push(`· ${name}: not present at ${from}`); continue }
      if (flags.dryRun === true) { results.push(`~ ${name}: merge ${from} into ${to}`); continue }
      mkdirSync(dirname(to), { recursive: true })
      const live = existsSync(to) ? readFileSync(to, 'utf8') : '[]\n'
      const merged = mergePrivatePatch(live, readFileSync(from, 'utf8'))
      writeFileSync(to, merged)
      results.push(`+ ${name}: merged root rows from ${from} into profile "${profile}"`)
      continue
    }
    // Model/UI rows live in the profile layer (a home layer would make the
    // settings editor read-only); credentials live in the home directory.
    const profile = flags.profile ?? process.env.DSH_JZ_PROFILE ?? 'web'
    const from = action !== 'export'
      ? join(target, name)
      : name === 'cordis.patch.yml' ? join(home, 'profiles', profile, PROFILE_PATCH_FILENAME) : join(home, name)
    const to = action === 'export'
      ? join(target, name)
      : name === 'cordis.patch.yml' ? join(home, 'profiles', profile, PROFILE_PATCH_FILENAME) : join(home, name)
    if (!existsSync(from)) { results.push(`· ${name}: not present at ${from}`); continue }
    if (flags.dryRun === true) { results.push(`~ ${name}: ${from} -> ${to}`); continue }
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(from, to)
    if (action === 'import' && name === '.credentials.yaml') chmodSync(to, 0o600)
    results.push(`+ ${name}: ${from} -> ${to}`)
  }
  for (const line of results) process.stdout.write(`${line}\n`)
  return 0
}

function dshHome() {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh')
  return join(home)
}

function cmdDoctor(flags) {
  const checks = []
  const add = (ok, label, detail) => checks.push({ ok, label, detail })
  const version = dshVersion()
  add(version !== undefined, 'dsh', version ?? 'not found on PATH')
  add(hasCommand('git'), 'git', hasCommand('git') ? 'available' : 'not found on PATH')
  add(hasCommand('pnpm'), 'pnpm', hasCommand('pnpm') ? 'available' : 'not found (npm and link: sources still work)')

  const profilesDir = dshProfilesDir()
  add(existsSync(profilesDir), 'profiles', profilesDir)

  let distribution
  try {
    distribution = loadDistribution(flags)
    add(true, 'manifest', join(distribution.root, MANIFEST_NAME))
  } catch (error) {
    add(false, 'manifest', error.message)
  }

  if (distribution !== undefined) {
    const planned = plan(distribution, { only: onlyIds(flags), profile: flags.profile })
    add(planned.problems.length === 0, 'checkouts', planned.problems.length === 0 ? 'clean' : planned.problems.join('; '))
    for (const plugin of distribution.plugins) {
      for (const profile of plugin.profiles) {
        if (!existsSync(join(profilesDir, profile, 'package.json'))) {
          add(false, `profile ${profile}`, `not initialized; run: dsh plugin --profile ${profile} add ${plugin.package}`)
        }
      }
    }
  }

  for (const check of checks) process.stdout.write(`${check.ok ? '✓' : '✗'} ${check.label.padEnd(16)} ${check.detail}\n`)
  return checks.every((check) => check.ok) ? 0 : 1
}

function cmdBootstrap(args, flags) {
  const url = args[0]
  if (url === undefined) {
    process.stderr.write('usage: dsh-jz bootstrap <git-url> [--profile web] [--home <dir>]\n')
    return 2
  }
  const result = bootstrap(url, {
    profile: flags.profile ?? 'web',
    home: flags.home === undefined ? undefined : resolve(flags.home),
    packageDir: SELF_PACKAGE_DIR,
    dryRun: flags.dryRun,
  })
  if (result.problems.length === 0) {
    process.stdout.write(`\nready: dsh --profile ${result.profile}\n`)
    return 0
  }
  for (const problem of result.problems) process.stderr.write(`! ${problem}\n`)
  return 1
}

function cmdInstall(flags) {
  const distribution = loadDistribution(flags)
  const profile = flags.profile ?? process.env.DSH_JZ_PROFILE ?? 'web'
  const run = (command, args, cwd) => {
    process.stdout.write(`$ ${command} ${args.join(' ')}\n`)
    const result = spawnSync(command, args, { stdio: 'inherit', ...(cwd === undefined ? {} : { cwd }) })
    if (result.status !== 0) throw new Error(`${command} exited ${result.status}`)
  }
  try {
    // 1) The distribution itself is a package; link it so the profile owns it.
    run('dsh', ['plugin', '--profile', profile, 'add', `link:${SELF_PACKAGE_DIR}`])
    // 2) Record the home in the profile manifest so the plugin can find its manifest.
    const manifestPath = join(dshProfilesDir(), profile, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.jzDist = { ...(manifest.jzDist ?? {}), home: distribution.root }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    // 3) Mount it through the profile patch layer.
    const patchPath = join(dshProfilesDir(), profile, 'cordis.patch.yml')
    const text = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '[]\n'
    const marker = '# dsh-plugins-jzdist: the distribution plugin itself'
    if (!text.includes(marker)) {
      const block = `${marker}\n- insert:\n    - id: jz-dist\n      name: ${JSON.stringify('dsh-plugins-jzdist')}\n      config:\n        home: ${JSON.stringify(distribution.root)}\n`
      writeFileSync(patchPath, appendPatchBlock(text, block))
    }
    process.stdout.write(`installed dsh-plugins-jzdist into profile "${profile}"\n`)
    // 4) Bring the declared plugins in.
    const planned = plan(distribution, { only: onlyIds(flags), profile })
    const result = apply(distribution, planned, { dryRun: flags.dryRun })
    for (const problem of result.problems) process.stderr.write(`! ${problem}\n`)
    // The link dependencies just written need a resolver pass before the
    // profile can boot against them.
    if (flags.dryRun !== true) run('pnpm', ['install', '--silent'], join(dshProfilesDir(), profile))
    process.stdout.write(`run: dsh --profile ${profile}\n`)
    return result.problems.length === 0 ? 0 : 1
  } catch (error) {
    process.stderr.write(`dsh-jz install: ${error.message}\n`)
    return 1
  }
}

function cmdLaunch(flags) {
  const distribution = loadDistribution(flags)
  const profile = flags.profile ?? process.env.DSH_JZ_PROFILE ?? 'web'
  const planned = plan(distribution, { profile })
  if (planned.problems.length > 0) {
    process.stderr.write(`${renderPlan(distribution, planned)}\n`)
    process.stderr.write('dsh-jz: refusing to launch with problems above\n')
    return 1
  }
  const result = apply(distribution, planned, { dryRun: flags.dryRun })
  for (const problem of result.problems) process.stderr.write(`! ${problem}\n`)
  const args = ['--profile', profile, ...flags.passthrough]
  process.stdout.write(`$ dsh ${args.join(' ')}\n`)
  // `exec` (via a shell) so the launcher is replaced by the app: a supervisor
  // then tracks the real process, and signals reach it directly.
  const command = ['dsh', ...args].map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : JSON.stringify(part))).join(' ')
  const child = spawnSync('exec ' + command, { shell: true, stdio: 'inherit' })
  return child.status ?? 1
}

const exitCode = main(process.argv.slice(2))
process.exitCode = exitCode
