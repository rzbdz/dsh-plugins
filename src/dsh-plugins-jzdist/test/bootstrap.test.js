/**
 * The fresh-machine flow, exercised against a throwaway DSH_HOME.
 *
 * `bootstrap` is expected to work on a machine with no profiles at all: it
 * initializes the profile through the official `dsh plugin` command, links the
 * distribution, syncs the plugins and resolves the profile. The test uses
 * local git repositories, so it stays offline; it does require a real `dsh`.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bootstrap } from '../src/bootstrap.js'

const GIT = ['-c', 'user.name=test', '-c', 'user.email=test@example.com']

function git(dir, ...args) {
  return execFileSync('git', [...GIT, '-C', dir, ...args], { encoding: 'utf8' }).trim()
}

function makeRepo(dir, files, message = 'init') {
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', message)
  return dir
}

test('bootstrap restores a machine from a distribution URL', { skip: spawnSync('dsh', ['--version']).status !== 0 ? 'dsh is not installed' : false }, () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-boot-'))
  const previousHome = process.env.DSH_HOME
  try {
    // A plugin package, and a distribution that declares it.
    const pluginRepo = makeRepo(join(root, 'plugin-src'), {
      'package.json': JSON.stringify({ name: 'boot-widget', version: '1.0.0', type: 'module', main: 'lib/entry.js' }),
      'lib/entry.js': 'export function apply() {}\nexport const name = "boot-widget"\n',
    })
    const distRepo = makeRepo(join(root, 'dist-src'), {
      'pluginlists.toml': `
[source]
id = "boot"
url = "${pluginRepo}"

[[plugin]]
id = "widget"
package = "boot-widget"
kind = "git"
repo = "${pluginRepo}"
rev = "main"
profiles = ["web"]
rows = [
  { id = "boot-widget", name = "file:./lib/entry.js?jz=widget" },
]
`,
    })

    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    process.env.DSH_HOME = dshHome

    const result = bootstrap(`file://${distRepo}`, {
      profile: 'web',
      home: join(root, 'dist-clone'),
      packageDir: join(import.meta.dirname, '..'),
      log: () => {},
      step: () => {},
    })
    assert.deepEqual(result.problems, [])

    // The profile exists, from the shipped web template.
    const profileDir = join(dshHome, 'profiles', 'web')
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    assert.ok(manifest.dependencies['dsh-plugins-jzdist'])
    assert.ok(manifest.dependencies['boot-widget'])
    assert.equal(manifest.jzDist.home, join(root, 'dist-clone'))

    // The distribution plugin is declared, the static rows are not needed.
    const patch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /id: jz-dist/)
    assert.doesNotMatch(patch, /boot-widget/)

    // The checkout and the profile link exist.
    assert.ok(existsSync(join(root, 'dist-clone', 'plugins', 'widget', 'lib', 'entry.js')))
    assert.ok(existsSync(join(profileDir, 'node_modules', 'boot-widget', 'package.json')))
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  }
})
