/**
 * Bootstrap: turn a distribution URL into a working machine.
 *
 * The target workflow is one command on a fresh machine:
 *
 *   npx dsh-plugins-jzdist bootstrap git@github.com:rzbdz/dsh-plugins.git --profile web
 *
 * which
 *   1. verifies `dsh` and `git`,
 *   2. clones the distribution repository to `~/.dsh-plugins/<source-id>`,
 *   3. links this package into the profile and records it in the patch layer,
 *   4. runs a sync (sources + profile wiring),
 *   5. installs the profile's dependencies with pnpm so the links resolve.
 *
 * Steps are idempotent, so re-running after a partial failure continues.
 *
 * @module dsh-plugins-jzdist/bootstrap
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Distribution, MANIFEST_NAME } from './manifest.js'
import { appendPatchBlock, apply, dshProfilesDir, dshVersion, hasCommand, plan } from './apply.js'

/** Where a bootstrap keeps cloned distributions: `$DSH_PLUGINS_REPOS`, else `~/.dsh-plugins`. */
export function distributionsHome(env = process.env) {
  const override = env.DSH_PLUGINS_REPOS
  if (override !== undefined && override.trim() !== '') return resolve(override.trim())
  return join(homedir(), '.dsh-plugins')
}

/**
 * Run a bootstrap.
 * @param {string} url git URL of the distribution repository.
 * @param {{ profile?: string, home?: string, packageDir: string, dryRun?: boolean, log?: (line: string) => void, step?: (name: string, state: 'ok'|'skip'|'fail', detail: string) => void }} options
 */
export function bootstrap(url, options) {
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`))
  const step = options.step ?? ((name, state, detail) => process.stdout.write(`${state === 'ok' ? '✓' : state === 'skip' ? '·' : '✗'} ${name.padEnd(22)} ${detail}\n`))
  const profile = options.profile ?? 'web'
  const dryRun = options.dryRun === true
  const problems = []

  // 1. tools
  const version = dshVersion()
  if (version === undefined) {
    step('dsh', 'fail', 'not found on PATH; install with: npm install -g @deepseek-ai/dsh')
    return { problems: ['dsh is not installed'], profile }
  }
  step('dsh', 'ok', version)
  if (!hasCommand('git')) {
    step('git', 'fail', 'not found on PATH')
    return { problems: ['git is not installed'], profile }
  }
  step('git', 'ok', 'available')

  if (dryRun) {
    log(`  would clone ${url} into ${distributionsHome()} and sync profiles ${profile}`)
    return { problems: [], profile, dryRun: true }
  }

  // 2. clone the distribution
  let home
  try {
    home = cloneDistribution(url, options.home, log)
    step('distribution', 'ok', home)
  } catch (error) {
    step('distribution', 'fail', error instanceof Error ? error.message : String(error))
    return { problems: [String(error)], profile }
  }

  // 3. install this package into every profile the distribution restores
  let distribution
  try {
    distribution = Distribution.load(home)
  } catch (error) {
    step('manifest', 'fail', error instanceof Error ? error.message : String(error))
    return { problems: [String(error)], profile }
  }
  const profiles = distribution.profiles()
  const installed = []
  for (const name of profiles) {
    try {
      installSelf(home, name, options.packageDir, log)
      installed.push(name)
    } catch (error) {
      step(`plugin ${name}`, 'fail', error instanceof Error ? error.message : String(error))
      problems.push(String(error))
    }
  }
  if (installed.length > 0) step('plugin', 'ok', `dsh-plugins-jzdist in ${installed.join(', ')}`)

  // 4. sync sources and wiring, one pass over every profile
  try {
    const planned = plan(distribution)
    const result = apply(distribution, planned, { log: (line) => log(`  ${line.trim()}`) })
    problems.push(...result.problems)
    step('sync', result.problems.length === 0 ? 'ok' : 'fail', `${result.changed.length} change(s)`)
  } catch (error) {
    step('sync', 'fail', error instanceof Error ? error.message : String(error))
    problems.push(String(error))
  }

  // 5. resolve each profile's new links
  for (const name of installed) {
    try {
      const dir = join(dshProfilesDir(), name)
      const install = spawnSync('pnpm', ['install', '--silent'], { cwd: dir, encoding: 'utf8' })
      if (install.status !== 0) throw new Error((install.stderr || '').trim() || `pnpm exited ${install.status}`)
      step(`profile ${name}`, 'ok', 'dependencies installed')
    } catch (error) {
      step(`profile ${name}`, 'fail', error instanceof Error ? error.message : String(error))
      problems.push(String(error))
    }
  }

  return { problems, profile, profiles, home }
}

/** Clone a distribution to its home, or fast-forward an existing clone. */
function cloneDistribution(url, explicitHome, log) {
  const target = explicitHome !== undefined
    ? resolve(explicitHome)
    : join(distributionsHome(), sourceIdFrom(url))
  if (!existsSync(join(target, '.git'))) {
    if (existsSync(target) && existsSync(join(target, MANIFEST_NAME))) {
      log(`  using existing distribution at ${target}`)
      return target
    }
    mkdirSync(dirname(target), { recursive: true })
    log(`  cloning ${url}`)
    const clone = spawnSync('git', ['clone', '--quiet', url, target], { encoding: 'utf8' })
    if (clone.status !== 0) throw new Error((clone.stderr || '').trim() || 'git clone failed')
  } else {
    const pull = spawnSync('git', ['-C', target, 'pull', '--ff-only', '--quiet'], { encoding: 'utf8' })
    if (pull.status !== 0) log(`  ! could not fast-forward ${target}: ${(pull.stderr || '').trim()}`)
  }
  if (!existsSync(join(target, MANIFEST_NAME))) throw new Error(`${target} has no ${MANIFEST_NAME}`)
  return target
}

function sourceIdFrom(url) {
  const base = url.replace(/\/+$/, '').replace(/\.git$/, '')
  return base.slice(base.lastIndexOf('/') + 1).replace(/[^a-z0-9._-]/gi, '-') || 'dsh-plugins'
}

/**
 * Link this package into a profile and record it in the patch layer.
 *
 * An absent profile is initialized through the official `dsh plugin` command,
 * which applies the shipped template for that profile name (`web` gets
 * base + web-app) and installs pnpm's view of it in one step.
 */
export function installSelf(home, profile, packageDir, log) {
  const profileDir = join(dshProfilesDir(), profile)
  const missing = !existsSync(join(profileDir, 'package.json'))
  const add = spawnSync('dsh', ['plugin', '--profile', profile, 'add', `link:${packageDir}`], { encoding: 'utf8' })
  if (add.status !== 0) throw new Error((add.stderr || add.stdout || '').trim() || `dsh plugin add exited ${add.status}`)
  if (missing) log(`  ${profile}: initialized from the shipped profile template`)

  const manifestPath = join(profileDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dependencies ??= {}
  // `dsh plugin add` records the spec it was given; normalize it to a relative
  // link so the profile stays portable inside the same machine.
  manifest.dependencies['dsh-plugins-jzdist'] = toLinkSpec(profileDir, packageDir)
  manifest.jzDist = { ...(manifest.jzDist ?? {}), home }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const patchPath = join(profileDir, 'cordis.patch.yml')
  const text = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '[]\n'
  const marker = '# dsh-plugins-jzdist: the distribution plugin itself'
  if (!text.includes(marker)) {
    const block = [
      marker,
      '- insert:',
      '    - id: jz-dist',
      '      name: "dsh-plugins-jzdist"',
      '      config:',
      `        home: ${JSON.stringify(home)}`,
      '',
    ].join('\n')
    writeFileSync(patchPath, appendPatchBlock(text, block))
  } else {
    // Refresh the recorded home in an already installed block.
    const updated = text.replace(/(# dsh-plugins-jzdist: the distribution plugin itself[\s\S]*?home: )"[^"]*"/, `$1${JSON.stringify(home)}`)
    if (updated !== text) writeFileSync(patchPath, updated)
  }
  log(`  ${profile}: dsh-plugins-jzdist -> ${toLinkSpec(profileDir, packageDir)}`)
}

function toLinkSpec(profileDir, packageDir) {
  return `link:${relative(profileDir, packageDir).split(sep).join('/')}`
}
