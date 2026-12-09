/**
 * Machine-side operations: probe, sync, plan, apply.
 *
 * The model this module implements:
 *
 *   distribution repo (this one)          machine
 *   ───────────────────────────           ───────────────────────────────
 *   pluginlists.toml          ──sync──▶   ~/.dsh-plugins/plugins/<name>/   (git checkout, gitignored here)
 *                                         ~/.dsh/profiles/<profile>/package.json   (link: dependency)
 *                                         ~/.dsh/profiles/<profile>/cordis.patch.yml (rows)
 *
 * The distribution repo is the only thing backed up. `dsh-jz sync` turns it
 * into a machine: it clones every git plugin into its slot (or updates it),
 * records each as a `link:` dependency of the profiles it belongs to, and
 * writes the loader rows into those profiles' patch layers. `dsh-jz plan`
 * prints the same steps without touching anything.
 *
 * Plugins an operator modified in place stay modified: sync uses
 * `git merge --ff-only`, so a dirty or diverged checkout is reported and left
 * alone rather than reset.
 *
 * @module dsh-plugins-jzdist/apply
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Distribution, describePlugin } from './manifest.js'

/** Environment variable that relocates the machine-local checkout root. */
export const ROOT_ENV = 'DSH_PLUGINS_ROOT'

/** Marker comments around the block this tool owns in a profile patch file. */
const BLOCK_START = '# >>> dsh-plugins-jzdist: managed rows (dsh-jz sync rewrites this block) >>>'
const BLOCK_END = '# <<< dsh-plugins-jzdist <<<'

/** Run a command, returning stdout; throws with stderr on failure. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  if (result.error !== undefined) throw new Error(`${command}: ${result.error.message}`)
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim() || `exit ${result.status}`
    throw new Error(`${command} ${args.join(' ')}: ${detail}`)
  }
  return result.stdout
}

/** Whether `command` resolves on PATH. */
export function hasCommand(command) {
  const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { encoding: 'utf8' })
  return result.status === 0 && (result.stdout || '').trim() !== ''
}

/** `dsh`'s version, or undefined when it is not installed. */
export function dshVersion() {
  try {
    return run('dsh', ['--version']).trim()
  } catch {
    return undefined
  }
}

/** Where DSH keeps its profiles: `$DSH_HOME/profiles`, else `~/.dsh/profiles`. */
export function dshProfilesDir(env = process.env) {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : join(homedir(), '.dsh')
  return join(home, 'profiles')
}

/**
 * The machine-local checkout root for a distribution: the distributed repo
 * itself unless `$DSH_PLUGINS_ROOT` relocates it, in which case checkouts live
 * under that root beside a copy of the manifest location.
 * @param {Distribution} distribution
 * @param {NodeJS.ProcessEnv} [env]
 */
export function machinePluginsDir(distribution, env = process.env) {
  const override = env[ROOT_ENV]
  if (override === undefined || override.trim() === '') return distribution.pluginsDir
  return resolve(override.trim())
}

/**
 * @typedef {object} PlanStep
 * @property {'clone'|'update'|'keep'|'install'|'link'|'rows'|'warn'|'profile-missing'} action
 * @property {string} plugin
 * @property {string} detail
 * @property {string[]} [profiles]
 */

/**
 * Probe the machine and decide what sync would do, without changing anything.
 * @param {Distribution} distribution
 * @param {{ env?: NodeJS.ProcessEnv, only?: string[], profile?: string, checkRemotes?: boolean }} [options]
 * @returns {{ steps: PlanStep[], problems: string[], profilesDir: string, pluginsDir: string }}
 */
export function plan(distribution, options = {}) {
  const env = options.env ?? process.env
  const profilesDir = dshProfilesDir(env)
  const pluginsDir = machinePluginsDir(distribution, env)
  const only = options.only === undefined || options.only.length === 0 ? undefined : new Set(options.only)
  const steps = []
  const problems = []

  for (const plugin of distribution.plugins) {
    if (only !== undefined && !only.has(plugin.id)) continue
    if (options.profile !== undefined && !plugin.profiles.includes(options.profile)) continue

    const targets = plugin.profiles.filter((profile) => existsSync(join(profilesDir, profile, 'package.json')))
    for (const profile of plugin.profiles) {
      if (!targets.includes(profile)) {
        steps.push({ action: 'init-profile', plugin: plugin.id, detail: `profile "${profile}" will be initialized from its shipped template`, profiles: [profile] })
      }
    }

    if (plugin.kind === 'git') {
      const dir = join(pluginsDir, plugin.name)
      if (!existsSync(join(dir, '.git'))) {
        steps.push({ action: 'clone', plugin: plugin.id, detail: `${describePlugin(plugin)} -> ${dir}` })
      } else {
        const state = checkoutState(dir, plugin)
        if (state.dirty) {
          problems.push(`${plugin.id}: checkout has uncommitted changes at ${dir}; left as-is (commit, stash or reset it, then re-run)`)
          steps.push({ action: 'warn', plugin: plugin.id, detail: 'local modifications present; skipping pull' })
        } else if (state.remote !== plugin.repo) {
          // The manifest points at a different repository (a fork, or a move):
          // retarget the remote first; the update below then follows it.
          steps.push({ action: 'retarget', plugin: plugin.id, detail: `origin ${state.remote} -> ${plugin.repo}` })
          if (state.behind > 0) steps.push({ action: 'update', plugin: plugin.id, detail: `${plugin.repo}#${plugin.rev ?? 'HEAD'} is ahead; fast-forward only` })
        } else if (state.diverged) {
          problems.push(`${plugin.id}: checkout diverged from ${plugin.repo}; left as-is`)
          steps.push({ action: 'warn', plugin: plugin.id, detail: `diverged from ${plugin.rev ?? 'HEAD'}; skipping pull` })
        } else if (state.behind > 0) {
          steps.push({ action: 'update', plugin: plugin.id, detail: `at ${state.head ?? '?'}, ${plugin.rev ?? 'origin/HEAD'} has ${state.behind} new commit(s); fast-forward only` })
        } else if (state.ahead > 0) {
          steps.push({ action: 'keep', plugin: plugin.id, detail: `local commits on ${plugin.rev ?? 'the branch'}; kept` })
        }
      }
    } else if (plugin.kind === 'npm') {
      steps.push({ action: 'install', plugin: plugin.id, detail: `${plugin.package}@${plugin.version} -> ${join(pluginsDir, plugin.name)}` })
    } else {
      const target = join(pluginsDir, plugin.name)
      steps.push({ action: 'install', plugin: plugin.id, detail: `${plugin.kind} ${plugin.url} -> ${target}` })
    }

    if (plugin.enabled && targets.length > 0) {
      for (const profile of targets) {
        const wired = wiringState(distribution, join(profilesDir, profile), plugin, pluginsDir)
        if (!wired.linked) steps.push({ action: 'link', plugin: plugin.id, detail: `${plugin.package} -> profiles/${profile}/node_modules (link:)`, profiles: [profile] })
        if (!wired.rows) steps.push({ action: 'rows', plugin: plugin.id, detail: `${plugin.rows.length} row(s) into profiles/${profile}/cordis.patch.yml`, profiles: [profile] })
      }
    }
  }
  return { steps, problems, profilesDir, pluginsDir }
}

/** Whether a profile already records this plugin's link and rows. */
function wiringState(distribution, profileDir, plugin, pluginsDir) {
  let linked = true
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    linked = manifest.dependencies?.[plugin.package] === toLinkUrl(profileDir, join(pluginsDir, plugin.name))
  } catch {
    linked = false
  }
  let rows = true
  if (plugin.rows.length > 0) {
    try {
      const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
      // The distribution plugin mounts every row at runtime; a static block is
      // neither needed nor desired in that profile.
      if (manifest.dependencies?.['dsh-plugins-jzdist'] !== undefined) return { linked, rows: true }
      const patch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
      const start = patch.indexOf(BLOCK_START)
      const end = patch.indexOf(BLOCK_END)
      if (start === -1 || end === -1 || end < start) rows = false
      else {
        const managed = new Set(plugin.rows.map((row) => row.id))
        const block = patch.slice(start, end)
        rows = [...managed].every((id) => block.includes(`- id: ${id}\n`)) || plugin.rows.every((row) => block.includes(`- id: ${row.id}\n`))
      }
    } catch {
      rows = false
    }
  }
  return { linked, rows }
}

/** Read a git checkout's state against its declared remote. */
function checkoutState(dir, plugin) {
  const head = git(dir, ['rev-parse', '--short', 'HEAD']).trim()
  const dirty = git(dir, ['status', '--porcelain']) !== ''
  const remote = git(dir, ['remote', 'get-url', 'origin'], true).trim()
  const rev = plugin.rev
  let diverged = false
  let behind = 0
  let ahead = 0
  try {
    git(dir, ['fetch', '--quiet', '--prune', 'origin'])
    const target = rev === undefined ? '@{u}' : resolveGitRef(dir, rev)
    // Left/right counts against the declared base: commits only upstream has,
    // then commits only the checkout has. Local-only work is kept, never reset.
    const counts = git(dir, ['rev-list', '--left-right', '--count', `${target}...HEAD`]).trim().split(/\s+/).map(Number)
    behind = counts[0] ?? 0
    ahead = counts[1] ?? 0
    diverged = behind > 0 && ahead > 0
  } catch {
    diverged = false
  }
  return { head, dirty, diverged, behind, ahead, remote, declaredRemote: plugin.repo }
}

/** The local ref for a declared rev: a branch/tag name if one exists, else the rev itself. */
function resolveGitRef(dir, rev) {
  if (rev === undefined) return '@{u}'
  if (git(dir, ['rev-parse', '--verify', `refs/heads/${rev}`], true).trim() !== '') return `refs/heads/${rev}`
  if (git(dir, ['rev-parse', '--verify', `refs/tags/${rev}^{commit}`], true).trim() !== '') return rev
  if (git(dir, ['rev-parse', '--verify', `refs/remotes/origin/${rev}`], true).trim() !== '') return `origin/${rev}`
  return rev
}

function git(dir, args, allowFailure = false) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  if (result.status !== 0) {
    if (allowFailure) return ''
    throw new Error(`git -C ${dir} ${args.join(' ')}: ${(result.stderr || '').trim()}`)
  }
  return result.stdout
}

/**
 * Execute a plan.
 * @param {Distribution} distribution
 * @param {ReturnType<typeof plan>} planned
 * @param {{ log?: (line: string) => void, dryRun?: boolean }} [options]
 * @returns {{ changed: string[], skipped: string[], problems: string[] }}
 */
export function apply(distribution, planned, options = {}) {
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`))
  const changed = []
  const skipped = []
  const problems = [...planned.problems]
  const decisions = new Map()

  const byPlugin = new Map()
  for (const step of planned.steps) {
    if (!byPlugin.has(step.plugin)) byPlugin.set(step.plugin, [])
    byPlugin.get(step.plugin).push(step)
  }

  mkdirSync(planned.pluginsDir, { recursive: true })

  // Profiles a plugin names but that do not exist yet: `dsh plugin ... add`
  // applies the shipped template (base + web-app for "web"), so a fresh
  // machine ends up with the same profile shape as a configured one.
  const initProfiles = new Set(planned.steps.filter((step) => step.action === 'init-profile').flatMap((step) => step.profiles ?? []))
  // Profile initialization needs a concrete spec to run `dsh plugin add`, and
  // the profile must remember which package provides its template. A bundle
  // plugin declares itself; a row plugin needs a package name that exists.
  const initializers = new Map()
  for (const plugin of distribution.plugins) {
    for (const profile of plugin.profiles) {
      if (!initProfiles.has(profile)) continue
      if (plugin.bundle || !initializers.has(profile)) initializers.set(profile, plugin)
    }
  }
  for (const [profile, plugin] of initializers) {
    const dir = join(planned.profilesDir, profile)
    if (existsSync(join(dir, 'package.json'))) continue
    if (options.dryRun === true) { log(`  ~ init profile ${profile}`); continue }
    const add = spawnSync('dsh', ['plugin', '--profile', profile, 'add', plugin.package], { encoding: 'utf8' })
    if (add.status !== 0) {
      problems.push(`profile ${profile}: initialization failed: ${(add.stderr || add.stdout || '').trim()}`)
      continue
    }
    log(`  + initialized profile ${profile} (${plugin.package} template)`)
    changed.push(`profile:${profile}:init`)
  }

  for (const plugin of distribution.plugins) {
    const steps = byPlugin.get(plugin.id)
    if (steps === undefined) continue
    const dir = join(planned.pluginsDir, plugin.name)
    const decision = decide(plugin, dir, steps, log, problems)
    decisions.set(plugin.id, decision)
    if (decision.sync) {
      try {
        syncSource(plugin, dir, options.dryRun === true, log)
        changed.push(plugin.id)
      } catch (error) {
        problems.push(`${plugin.id}: ${error.message}`)
        decisions.set(plugin.id, { sync: false, mounted: false })
      }
    } else if (decision.reason !== undefined) {
      log(`  = ${plugin.id}: ${decision.reason}`)
      skipped.push(plugin.id)
    }
  }

  // Profile wiring: one pass per profile so the whole patch layer is rewritten once.
  const targets = new Set()
  for (const plugin of distribution.plugins) {
    const decision = decisions.get(plugin.id)
    if (decision === undefined || !decision.mounted || !plugin.enabled) continue
    for (const profile of plugin.profiles) targets.add(profile)
  }
  for (const profile of targets) {
    const dir = join(planned.profilesDir, profile)
    if (!existsSync(join(dir, 'package.json'))) continue
    const mounted = distribution.plugins.filter((plugin) => plugin.profiles.includes(profile) && decisions.get(plugin.id)?.mounted && plugin.enabled)
    try {
      const result = wireProfile(distribution, dir, profile, mounted, planned.pluginsDir, options.dryRun === true, log)
      if (result.packageChanged) changed.push(`profile:${profile}:package.json`)
      if (result.patchChanged) changed.push(`profile:${profile}:cordis.patch.yml`)
    } catch (error) {
      problems.push(`profile ${profile}: ${error.message}`)
    }
  }
  return { changed, skipped, problems }
}

/** Decide whether a plugin's source needs syncing and can be mounted. */
function decide(plugin, dir, steps, log, problems) {
  const clone = steps.find((step) => step.action === 'clone')
  const update = steps.find((step) => step.action === 'update')
  const warn = steps.find((step) => step.action === 'warn')
  const install = steps.find((step) => step.action === 'install')

  if (plugin.kind === 'git') {
    if (clone !== undefined) return { sync: true, mounted: true, reason: 'cloning' }
    const retarget = steps.find((step) => step.action === 'retarget')
    if (warn !== undefined) return { sync: false, mounted: true, reason: 'keeping local checkout as-is' }
    if (retarget !== undefined) return { sync: true, mounted: true, reason: 'retargeting remote' }
    if (update !== undefined) return { sync: true, mounted: true, reason: 'fast-forwarding' }
    return { sync: false, mounted: true, reason: 'up to date' }
  }
  if (install !== undefined) {
    // npm/tarball/zip: the checkout holds the installed package; a fresh install runs every sync.
    const fresh = !existsSync(join(dir, 'package.json'))
    return { sync: true, mounted: true, reason: fresh ? 'installing' : 'reinstalling' }
  }
  return { sync: false, mounted: existsSync(join(dir, 'package.json')), reason: undefined }
}

/** Clone or fast-forward one git plugin into its slot. */
function syncSource(plugin, dir, dryRun, log) {
  if (plugin.kind !== 'git') return installArchive(plugin, dir, dryRun, log)
  if (!existsSync(join(dir, '.git'))) {
    if (dryRun) { log(`  + clone ${plugin.id} -> ${dir}`); return }
    mkdirSync(dirname(dir), { recursive: true })
    const args = ['clone', '--quiet', ...(plugin.rev === undefined ? [] : ['--branch', plugin.rev]), plugin.repo, dir]
    try {
      run('git', args)
    } catch (error) {
      if (plugin.rev === undefined || !/Remote branch .* not found|couldn't find remote ref/i.test(error.message)) throw error
      // `rev` may be a commit rather than a branch: clone, then check it out.
      run('git', ['clone', '--quiet', plugin.repo, dir])
      run('git', ['-C', dir, 'checkout', '--quiet', plugin.rev])
    }
    log(`  + cloned ${plugin.id} (${plugin.rev ?? 'default branch'})`)
    return
  }
  const remote = git(dir, ['remote', 'get-url', 'origin'], true).trim()
  if (remote !== plugin.repo) {
    // A fork swap in the manifest: retarget the remote, keep local commits.
    if (dryRun) { log(`  ~ retarget ${plugin.id} origin ${remote} -> ${plugin.repo}`); return }
    run('git', ['-C', dir, 'remote', 'set-url', 'origin', plugin.repo])
    log(`  ~ retargeted ${plugin.id} origin to ${plugin.repo}`)
  }
  if (dryRun) { log(`  + fetch ${plugin.id}`); return }
  run('git', ['-C', dir, 'fetch', '--quiet', '--prune', 'origin'])
  const rev = plugin.rev ?? 'HEAD'
  const target = plugin.rev === undefined ? 'origin/HEAD' : plugin.rev
  const merge = spawnSync('git', ['-C', dir, 'merge', '--ff-only', '--quiet', target], { encoding: 'utf8' })
  if (merge.status !== 0) {
    throw new Error(`cannot fast-forward to ${rev}: ${(merge.stderr || '').trim() || 'not a fast-forward'}; resolve manually in ${dir}`)
  }
  log(`  + updated ${plugin.id} to ${rev}`)
}

/** Install a registry or archive plugin into its slot. */
function installArchive(plugin, dir) {
  const hasPkg = existsSync(join(dir, 'package.json'))
  if (plugin.kind === 'npm') {
    mkdirSync(dir, { recursive: true })
    if (!hasPkg) writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: `dsh-jz-${plugin.name}`, private: true }, null, 2)}\n`)
    run('pnpm', ['add', '--prefix', dir, `${plugin.package}@${plugin.version}`])
    return
  }
  throw new Error(`${plugin.kind} plugins are not supported by this version yet`)
}

/** Record a profile's managed dependencies and rows. */
function wireProfile(distribution, profileDir, profileName, plugins, pluginsDir, dryRun, log) {
  const manifestPath = join(profileDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dependencies ??= {}
  let packageChanged = false

  for (const plugin of plugins) {
    const sourceDir = join(pluginsDir, plugin.name)
    const url = toLinkUrl(profileDir, sourceDir)
    if (manifest.dependencies[plugin.package] !== url) {
      manifest.dependencies[plugin.package] = url
      packageChanged = true
      log(`  ${dryRun ? '~' : '+'} ${profileName}: ${plugin.package} -> link:${relative(profileDir, sourceDir)}`)
    }
    if (plugin.bundle) {
      manifest.dsh ??= {}
      manifest.dsh.profile ??= {}
      manifest.dsh.profile.bundles ??= []
      if (!manifest.dsh.profile.bundles.includes(plugin.package)) {
        manifest.dsh.profile.bundles.push(plugin.package)
        packageChanged = true
      }
    }
  }
  // Plugins that left the manifest: drop their profile link, their managed
  // rows and their checkout. Only paths this tool owns are touched.
  // Orphans are judged against the whole distribution, not this profile's
  // subset: a checkout belonging to another profile is not an orphan.
  const managedNames = new Set(distribution.plugins.map((plugin) => plugin.name))
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || managedNames.has(entry.name) || entry.name.startsWith('.')) continue
    const orphan = join(pluginsDir, entry.name)
    if (!existsSync(join(orphan, '.git')) && !existsSync(join(orphan, 'package.json'))) continue
    // Safety: a directory still reachable from any declared checkout (two ids
    // may share one slot) is not an orphan.
    if ([...managedNames].some((name) => join(pluginsDir, name) === orphan)) continue
    if (dryRun) { log(`  ~ remove orphan checkout ${entry.name}`); continue }
    rmSync(orphan, { recursive: true, force: true })
    log(`  - removed orphan checkout ${entry.name}`)
  }
  // Drop dependencies this tool previously managed but the manifest no longer lists.
  for (const [name, spec] of Object.entries(manifest.dependencies)) {
    if (typeof spec === 'string' && spec.startsWith('link:') && pointsInto(spec, pluginsDir, profileDir) && !plugins.some((plugin) => plugin.package === name)) {
      delete manifest.dependencies[name]
      packageChanged = true
      log(`  ${dryRun ? '~' : '-'} ${profileName}: ${name} (no longer in the manifest)`)
    }
  }
  if (packageChanged && !dryRun) writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  // Rewrite the owned block in the profile patch layer. When the profile
  // carries the distribution plugin, that plugin mounts the rows at runtime,
  // so the static block would only duplicate it: the block is emptied.
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const before = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '[]\n'
  const runtimeMounted = manifest.dependencies['dsh-plugins-jzdist'] !== undefined && !distribution.keepRows
  const rows = runtimeMounted ? [] : renderRows(distribution, plugins, profileDir, pluginsDir)
  // A row id may already be declared outside the managed block (an older
  // hand-written entry). dsh refuses a duplicate id whose name differs, and a
  // duplicate id whose name matches is still ambiguous, so a managed id
  // shadows the unmanaged declaration: those rows are commented out here and
  // restored if the plugin leaves the manifest.
  const shadowed = new Set(plugins.flatMap((plugin) => plugin.rows.map((row) => row.id)))
  const { text: unmanaged, changes } = shadowOutsideBlock(before, shadowed, distribution, rowNameForProfile(distribution, plugins, pluginsDir))
  const after = spliceBlock(unmanaged, rows)
  const patchChanged = after !== before
  if (patchChanged && !dryRun) writeFileSync(patchPath, after)
  if (patchChanged) log(`  ${dryRun ? '~' : '+'} ${profileName}: cordis.patch.yml rows (${plugins.reduce((n, p) => n + p.rows.length, 0)})`)
  for (const change of changes) log(`  ${dryRun ? '~' : '-'} ${profileName}: ${change}`)

  return { packageChanged, patchChanged }
}

/** A `link:` spec relative to the profile, the form dsh's plugin manager records. */
function toLinkUrl(profileDir, sourceDir) {
  return `link:${relative(profileDir, sourceDir).split(sep).join('/')}`
}

function pointsInto(spec, pluginsDir, profileDir) {
  // Compare the declared path first: a checkout that a rename removed no
  // longer resolves, and its `realpath` would silently fall outside the tree.
  const target = resolve(profileDir, spec.slice('link:'.length))
  if (target.startsWith(pluginsDir + sep)) return true
  try {
    return realpathSync(target).startsWith(realpathSync(pluginsDir) + sep)
  } catch {
    return false
  }
}

/** Render the explicit rows for a set of plugins. */
function renderRows(distribution, plugins, profileDir) {
  // Profile-layer patches address rows the bundle layers already inserted;
  // a top-level `- id:` with no such row is dropped by the loader. A row this
  // distribution introduces therefore has to be *inserted*, and the whole
  // insert list is one patch.
  const out = []
  const lines = []
  for (const plugin of plugins) {
    for (const row of plugin.rows) {
      const name = row.source === '@installed' ? row.name : distribution.rowName(plugin, row)
      lines.push('    - id: ' + row.id)
      lines.push(`      name: ${yamlString(name)}`)
      if (row.config !== undefined) {
        lines.push('      config:')
        lines.push(...yamlFromJson(row.config, '        '))
      }
    }
  }
  if (lines.length === 0) return []
  out.push('- insert:')
  out.push(...lines)
  return out
}

/** Serialize plain JSON values as block-style YAML that the loader accepts. */
function yamlFromJson(value, indent) {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}[]`]
    const out = []
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const nested = yamlFromJson(item, `${indent}  `)
        out.push(`${indent}- ${nested[0].trimStart()}`)
        out.push(...nested.slice(1))
      } else {
        out.push(`${indent}- ${yamlScalar(item)}`)
      }
    }
    return out
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
    if (entries.length === 0) return [`${indent}{}`]
    const out = []
    for (const [key, item] of entries) {
      if (item !== null && typeof item === 'object') {
        out.push(`${indent}${yamlString(key)}:`)
        out.push(...yamlFromJson(item, `${indent}  `))
      } else {
        out.push(`${indent}${yamlString(key)}: ${yamlScalar(item)}`)
      }
    }
    return out
  }
  return [`${indent}${yamlScalar(value)}`]
}

function yamlScalar(value) {
  if (typeof value === 'string') return yamlString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  return yamlString(String(value))
}

const NEEDS_QUOTE = /^$|^[-?:,[\]{}#&*!|>'"%@`]|: | #|^[\d.+-]+$|^(true|false|null|~)$|[\n\t]/

function yamlString(value) {
  const text = String(value)
  if (!NEEDS_QUOTE.test(text) && !/^[A-Za-z0-9_./@?=&+~%-]+$/.test(text)) return JSON.stringify(text)
  if (/^[A-Za-z0-9_./@?=&+~%:-]+$/.test(text) && !/^[\d.+-]+$/.test(text) && !/^(true|false|null|~)$/.test(text)) return text
  return JSON.stringify(text)
}

/** Replace the managed block in a patch file, keeping everything around it. */
export function spliceBlock(text, rowLines) {
  const block = rowLines.length === 0
    ? ''
    : `${BLOCK_START}\n${rowLines.join('\n')}\n${BLOCK_END}\n`
  const start = text.indexOf(BLOCK_START)
  const end = text.indexOf(BLOCK_END)
  if (start !== -1 && end !== -1 && end > start) {
    const head = text.slice(0, start)
    const tail = text.slice(end + BLOCK_END.length).replace(/^\r?\n/, '')
    return `${head}${block}${tail}`
  }
  if (block === '') return text
  const base = text.trim() === '' || text.trim() === '[]' ? '# Patch layer managed in part by dsh-plugins-jzdist.\n' : `${text.replace(/\s*$/, '')}\n\n`
  return `${base}${block}`
}

/** A human-readable one-line-per-step rendering of a plan. */
export function renderPlan(distribution, planned) {
  const lines = []
  lines.push(`distribution ${distribution.source.id} (${distribution.source.name})`)
  lines.push(`  plugins   ${planned.pluginsDir}`)
  lines.push(`  profiles  ${planned.profilesDir}`)
  lines.push('')
  const order = ['init-profile', 'clone', 'install', 'retarget', 'update', 'link', 'rows', 'warn']
  const glyph = { 'init-profile': '+', clone: '+', update: '~', install: '+', retarget: '~', link: '+', rows: '+', warn: '!' }
  for (const action of order) {
    const steps = planned.steps.filter((step) => step.action === action)
    for (const step of steps) lines.push(`  ${glyph[action] ?? ' '} [${step.plugin}] ${step.detail}`)
  }
  if (planned.problems.length > 0) {
    lines.push('')
    lines.push('problems:')
    for (const problem of planned.problems) lines.push(`  ! ${problem}`)
  }
  return lines.join('\n')
}

/** The expanded `name` for each managed row id, across the plugins being wired. */
function rowNameForProfile(distribution, plugins, pluginsDir) {
  const map = new Map()
  for (const plugin of plugins) {
    for (const row of plugin.rows) {
      map.set(row.id, row.source === '@installed' ? row.name : distribution.rowName(plugin, row))
    }
  }
  return map
}

/**
 * Comment out top-level entries in a patch file whose `id` is managed, leaving
 * everything else — and the managed block itself — untouched.
 *
 * The comment is a single `#` line through the entry's block, so the effect is
 * reversible by hand and the reasons stay visible next to the disabled entry.
 */
export function shadowOutsideBlock(text, ids, distribution, managedNames) {
  const start = text.indexOf(BLOCK_START)
  const end = text.indexOf(BLOCK_END)
  const head = start === -1 ? text : text.slice(0, start)
  const tail = start === -1 ? '' : text.slice(end + BLOCK_END.length)
  const lines = head.split('\n')
  const out = []
  const changes = []
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*- id: "?([A-Za-z0-9._:-]+)"?\s*$/.exec(lines[i])
    if (match === null || !ids.has(match[1])) { out.push(lines[i]); continue }
    // Collect this entry: the header line and its indented continuation.
    let j = i + 1
    while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j] === '') && !/^\s*- id:/.test(lines[j])) j++
    const block = lines.slice(i, j)
    const nameLine = block.find((line) => /^\s+name:/.test(line))
    out.push(`# Disabled by dsh-jz: id "${match[1]}" is managed by the distribution block below.`)
    if (nameLine !== undefined) out.push(`# was:${nameLine}`)
    for (const line of block) out.push(`# ${line}`)
    changes.push(`shadowed pre-existing row "${match[1]}" (${nameLine === undefined ? 'no name' : nameLine.trim()})`)
    i = j - 1
  }
  return { text: out.join('\n') + tail, changes }
}

/**
 * Append a top-level patch block to a profile patch layer, keeping comments.
 *
 * A freshly initialized profile's layer is a comment header plus a bare `[]`.
 * Appending entries to that document would make it `[]` followed by `- ...`,
 * which is not valid YAML, so the empty-array line is dropped first.
 */
export function appendPatchBlock(text, block) {
  const withoutEmpty = text
    .split('\n')
    .filter((line) => line.trim() !== '[]')
    .join('\n')
    .replace(/\s*$/, '')
  return `${withoutEmpty}\n\n${block}`
}

/** Whether a patch layer holds no entries (comments and `[]` only). */
export function isEmptyPatchLayer(text) {
  return text.split('\n').every((line) => {
    const trimmed = line.trim()
    return trimmed === '' || trimmed === '[]' || trimmed.startsWith('#')
  })
}

/**
 * Merge a saved private patch layer into a live one.
 *
 * Rows from `incoming` are placed before the distribution's managed block;
 * anything after that block (the jz-dist row) stays as the live file has it,
 * so a restore never relocates the plugin that performs the restore.
 */
export function mergePrivatePatch(live, incoming) {
  const cut = (text) => {
    const at = text.indexOf('# dsh-plugins-jzdist: the distribution plugin itself')
    return at === -1 ? [text, ''] : [text.slice(0, at), text.slice(at)]
  }
  const [incomingHead] = cut(incoming)
  const [, liveTail] = cut(live)
  const body = incomingHead.replace(/^# Your patch layer[\s\S]*?\n\n/, '').trim()
  if (body === '' || body === '[]') return live
  if (live.includes(body)) return live
  return `${body}\n\n${liveTail.trimStart()}`
}
