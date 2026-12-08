/**
 * Federation: a distribution includes another distribution's manifest.
 *
 * Both "repositories" are local git checkouts, so the test exercises the real
 * clone path without network access.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadFederation } from '../src/federation.js'

const GIT = ['-c', 'user.name=test', '-c', 'user.email=test@example.com']

function git(dir, ...args) {
  return execFileSync('git', [...GIT, '-C', dir, ...args], { encoding: 'utf8' }).trim()
}

function makeRepo(dir, files, message = 'init') {
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', message)
  return dir
}

function pluginManifest(remote, id, packageName) {
  return `
[source]
id = "s"
url = "${remote}"

[[plugin]]
id = "${id}"
package = "${packageName}"
kind = "git"
repo = "${remote}"
rev = "main"
profiles = ["web"]
rows = [
  { id = "${id}-row", name = "file:./lib/entry.js?jz=${id}" },
]
`
}

test('an included repository contributes prefixed plugins', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-fed-'))
  try {
    // The included repository ships one plugin pointing at a local package.
    const packageDir = makeRepo(join(root, 'package-src'), {
      'package.json': JSON.stringify({ name: 'other-widget', version: '1.0.0' }),
      'lib/entry.js': 'export const name = "other-widget"\n',
    })
    const includedRepo = makeRepo(join(root, 'included-repo'), {
      'pluginlists.toml': pluginManifest(packageDir, 'widget', 'other-widget'),
    })

    // The root distribution includes it.
    const main = join(root, 'main')
    makeRepo(main, {
      'pluginlists.toml': `
[source]
id = "main"
url = "${packageDir}"

[[repo]]
id = "oss"
url = "${includedRepo}"

[[plugin]]
id = "own"
package = "own-widget"
kind = "git"
repo = "${packageDir}"
rev = "main"
profiles = ["web"]
rows = [
  { id = "own-row", name = "file:./lib/entry.js?jz=own" },
]
`,
    })

    const result = loadFederation(main, { fetch: true, log: () => {} })
    assert.deepEqual(result.problems, [])
    assert.equal(result.repos.length, 1)
    assert.equal(result.repos[0].id, 'oss')
    assert.equal(result.repos[0].added, 1)
    // The local plugin keeps its id; the included one is namespaced.
    assert.deepEqual(result.distribution.plugins.map((plugin) => plugin.id).sort(), ['oss/widget', 'own'])
    const included = result.distribution.plugins.find((plugin) => plugin.id === 'oss/widget')
    assert.equal(included.originRepo, 'oss')
    assert.equal(included.package, 'other-widget')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('without fetch, an uncloned repository is reported, not fatal', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-fed-'))
  try {
    const packageDir = makeRepo(join(root, 'pkg'), { 'package.json': '{}' })
    const main = join(root, 'main')
    makeRepo(main, {
      'pluginlists.toml': `
[source]
id = "main"
url = "${packageDir}"

[[repo]]
id = "missing"
url = "${join(root, 'does-not-exist')}"

[[plugin]]
id = "own"
kind = "git"
repo = "${packageDir}"
rev = "main"
profiles = ["web"]
rows = [
  { id = "own-row", name = "x" },
]
`,
    })
    const result = loadFederation(main, { fetch: false, log: () => {} })
    // Missing repos are skipped silently in discovery mode; the local plugin survives.
    assert.equal(result.distribution.plugins.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
