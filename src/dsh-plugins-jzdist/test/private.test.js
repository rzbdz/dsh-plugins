import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const CLI = join(import.meta.dirname, '..', 'bin', 'dsh-jz.js')

function run(args, env) {
  return execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
}

test('private export and import round-trip the profile layer and credentials', () => {
  const root = mkdtempSync(join(tmpdir(), 'jzdist-private-'))
  try {
    const home = join(root, 'dsh-home')
    const stash = join(root, 'stash')
    const profile = join(home, 'profiles', 'web')
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: llm-deepseek\n  config:\n    baseURL: https://example.invalid/v1\n')
    writeFileSync(join(home, '.credentials.yaml'), 'version: 1\nrecords: {}\n', { mode: 0o600 })

    run(['private', 'export', stash], { DSH_HOME: home })
    assert.ok(existsSync(join(stash, 'cordis.patch.yml')))
    assert.ok(existsSync(join(stash, '.credentials.yaml')))

    // A fresh home restores them into the profile layer.
    const fresh = join(root, 'fresh-home')
    const freshProfile = join(fresh, 'profiles', 'web')
    mkdirSync(freshProfile, { recursive: true })
    run(['private', 'import', stash], { DSH_HOME: fresh })
    assert.match(readFileSync(join(freshProfile, 'cordis.patch.yml'), 'utf8'), /example\.invalid/)
    assert.match(readFileSync(join(fresh, '.credentials.yaml'), 'utf8'), /version: 1/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
