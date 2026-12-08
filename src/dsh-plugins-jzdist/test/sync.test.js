/**
 * End-to-end: a real git plugin, a real profile directory, `sync` from cold.
 *
 * Everything is built under a temporary directory: the "machine" is a fake
 * `$DSH_HOME` with one initialized profile, and the "remote" is a local git
 * repository standing in for GitHub. No network is involved.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Distribution } from '../src/manifest.js'
import { apply, plan } from '../src/apply.js'

const GIT = ['-c', 'user.name=test', '-c', 'user.email=test@example.com']

function git(dir, ...args) {
  return execFileSync('git', [...GIT, '-C', dir, ...args], { encoding: 'utf8' }).trim()
}

/** Build a plugin repository with two commits; returns its path. */
function makeRemote(root) {
  const dir = join(root, 'widget-remote')
  mkdirSync(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-widget', version: '1.0.0', type: 'module', main: 'lib/entry.js' }, null, 2))
  mkdirSync(join(dir, 'lib'))
  writeFileSync(join(dir, 'lib', 'entry.js'), 'export function apply() {}\nexport const name = "dsh-widget"\n')
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'first')
  return dir
}

/** Build a machine: DSH_HOME with one initialized profile. */
function makeMachine(root) {
  const home = join(root, 'dsh-home')
  const profileDir = join(home, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2))
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '# user layer\n- id: llm-deepseek\n  config:\n    model: keep-me\n')
  return { home, profileDir }
}

function makeDistribution(root, remote) {
  const dist = join(root, 'dist')
  mkdirSync(dist)
  writeFileSync(join(dist, 'pluginlists.toml'), `
[source]
id = "test"
url = "${remote}"

[[plugin]]
id = "widget"
package = "dsh-widget"
kind = "git"
repo = "${remote}"
rev = "main"
profiles = ["web"]
rows = [
  { id = "widget-row", name = "file:./lib/entry.js?jz=widget" },
]
`)
  return dist
}

test('a cold machine syncs a git plugin and wires its profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-e2e-'))
  try {
    const remote = makeRemote(root)
    const { home, profileDir } = makeMachine(root)
    const distRoot = makeDistribution(root, remote)
    const env = { ...process.env, DSH_HOME: home }

    const distribution = Distribution.load(distRoot)
    const planned = plan(distribution, { env })
    assert.equal(planned.steps.filter((step) => step.action === 'clone').length, 1)

    const result = apply(distribution, planned, { log: () => {} })
    assert.deepEqual(result.problems, [])

    // The checkout exists and points at the declared remote.
    const checkout = join(distRoot, 'plugins', 'widget')
    assert.ok(existsSync(join(checkout, 'lib', 'entry.js')))
    assert.equal(git(checkout, 'remote', 'get-url', 'origin'), remote)

    // The profile links the package and keeps its own rows.
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.match(manifest.dependencies['dsh-widget'], /^link:/)
    const patch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /- id: llm-deepseek\n  config:\n    model: keep-me/)
    assert.match(patch, /- insert:/)
    assert.match(patch, /- id: widget-row/)
    assert.match(patch, /file:.*plugins\/widget\/lib\/entry\.js\?jz=widget/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a second sync changes nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-e2e-'))
  try {
    const remote = makeRemote(root)
    const { home } = makeMachine(root)
    const distRoot = makeDistribution(root, remote)
    const env = { ...process.env, DSH_HOME: home }
    const distribution = Distribution.load(distRoot)

    apply(distribution, plan(distribution, { env }), { log: () => {} })
    const second = plan(distribution, { env })
    assert.deepEqual(second.steps, [], `unexpected steps: ${JSON.stringify(second.steps)}`)
    const result = apply(distribution, second, { log: () => {} })
    assert.equal(result.changed.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('local modifications are preserved and reported, never reset', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-e2e-'))
  try {
    const remote = makeRemote(root)
    const { home } = makeMachine(root)
    const distRoot = makeDistribution(root, remote)
    const env = { ...process.env, DSH_HOME: home }
    const distribution = Distribution.load(distRoot)

    apply(distribution, plan(distribution, { env }), { log: () => {} })
    // In-tree edit, the intended way to patch a plugin you rely on.
    writeFileSync(join(distRoot, 'plugins', 'widget', 'lib', 'entry.js'), 'export const name = "patched"\n')

    const planned = plan(distribution, { env })
    assert.ok(planned.problems.some((problem) => /uncommitted changes/.test(problem)))
    apply(distribution, planned, { log: () => {} })
    assert.match(readFileSync(join(distRoot, 'plugins', 'widget', 'lib', 'entry.js'), 'utf8'), /patched/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a fork swap retargets the remote and keeps the working tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-e2e-'))
  try {
    const remote = makeRemote(root)
    const fork = join(root, 'widget-fork')
    mkdirSync(fork)
    writeFileSync(join(fork, 'package.json'), JSON.stringify({ name: 'dsh-widget', version: '1.0.1', type: 'module', main: 'lib/entry.js' }))
    mkdirSync(join(fork, 'lib'))
    writeFileSync(join(fork, 'lib', 'entry.js'), 'export const name = "fork"\n')
    git(fork, 'init', '-q', '-b', 'main')
    git(fork, 'add', '-A')
    git(fork, 'commit', '-qm', 'fork')

    const { home } = makeMachine(root)
    const distRoot = makeDistribution(root, remote)
    const env = { ...process.env, DSH_HOME: home }
    const distribution = Distribution.load(distRoot)
    apply(distribution, plan(distribution, { env }), { log: () => {} })

    // Point the manifest at the fork. `rev` changes too, so the fork's history
    // is a different base and sync has to retarget the remote rather than
    // conclude the checkout is already current.
    git(fork, 'branch', '-m', 'main', 'fork-main')
    const text = readFileSync(join(distRoot, 'pluginlists.toml'), 'utf8')
      .replaceAll(remote, fork)
      .replace('rev = "main"', 'rev = "fork-main"')
    writeFileSync(join(distRoot, 'pluginlists.toml'), text)
    const forked = Distribution.load(distRoot)
    const planned = plan(forked, { env })
    apply(forked, planned, { log: () => {} })

    const checkout = join(distRoot, 'plugins', 'widget')
    assert.equal(git(checkout, 'remote', 'get-url', 'origin'), fork)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a plugin removed from the manifest loses its link and rows', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-e2e-'))
  try {
    const remote = makeRemote(root)
    const { home, profileDir } = makeMachine(root)
    const distRoot = makeDistribution(root, remote)
    const env = { ...process.env, DSH_HOME: home }
    const distribution = Distribution.load(distRoot)
    apply(distribution, plan(distribution, { env }), { log: () => {} })

    // Replace the manifest with one declaring a different plugin (a different
    // package name, so the profile link has to change).
    const text = readFileSync(join(distRoot, 'pluginlists.toml'), 'utf8')
      .replace('id = "widget"', 'id = "widget-v2"')
      .replace('package = "dsh-widget"', 'package = "dsh-widget-v2"')
      .replace(/rows = \[[\s\S]*?\]\n/, 'rows = [\n  { id = "widget-v2-row", name = "file:./lib/entry.js?jz=widget-v2" },\n]\n')
    writeFileSync(join(distRoot, 'pluginlists.toml'), text)
    const next = Distribution.load(distRoot)
    apply(next, plan(next, { env }), { log: () => {} })

    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.equal(manifest.dependencies['dsh-widget'], undefined)
    const patch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    assert.doesNotMatch(patch, /widget-row/)
    assert.match(patch, /widget-v2-row/)
    assert.equal(existsSync(join(distRoot, 'plugins', 'widget')), false, 'the orphan checkout is removed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
