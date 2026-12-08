import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Distribution, MANIFEST_NAME, ManifestError, describePlugin, validateManifest } from '../src/manifest.js'
import { appendPatchBlock, isEmptyPatchLayer, renderPlan, spliceBlock } from '../src/apply.js'

function valid() {
  return {
    source: { id: 'jzdist', url: 'git@github.com:example/plugins.git' },
    plugin: [{
      id: 'widget',
      kind: 'git',
      repo: 'git@github.com:example/widget.git',
      rows: [{ id: 'widget', name: 'file:./lib/entry.js?jz=widget' }],
    }],
  }
}

test('a minimal git plugin validates and fills defaults', () => {
  const manifest = validateManifest(valid(), 'fixture')
  const [plugin] = manifest.plugins
  assert.equal(plugin.package, 'widget')
  assert.equal(plugin.name, 'widget')
  assert.deepEqual(plugin.profiles, ['web'])
  assert.equal(plugin.path, '.')
  assert.equal(plugin.enabled, true)
})

test('the source supplies a default remote and default profiles', () => {
  const raw = valid()
  delete raw.plugin[0].repo
  raw.source.default_profiles = ['tui']
  manifest: {
    const manifest = validateManifest(raw, 'fixture')
    assert.equal(manifest.plugins[0].repo, 'git@github.com:example/plugins.git')
    assert.deepEqual(manifest.plugins[0].profiles, ['tui'])
  }
})

test('duplicate plugin ids are rejected', () => {
  const raw = valid()
  raw.plugin.push(structuredClone(raw.plugin[0]))
  assert.throws(() => validateManifest(raw, 'fixture'), (error) => error instanceof ManifestError && /declared twice/.test(error.message))
})

test('a git plugin needs rows or bundle', () => {
  const raw = valid()
  delete raw.plugin[0].rows
  assert.throws(() => validateManifest(raw, 'fixture'), /rows = \[\.\.\.\] or bundle = true/)
})

test('npm plugins need a version; archive plugins need a URL', () => {
  for (const [kind, missing] of [['npm', /needs version/], ['zip', /needs url/]]) {
    const raw = valid()
    Object.assign(raw.plugin[0], { kind, rows: undefined })
    assert.throws(() => validateManifest(raw, 'fixture'), missing)
  }
})

test('a path may not escape the checkout', () => {
  const raw = valid()
  raw.plugin[0].path = '../outside'
  assert.throws(() => validateManifest(raw, 'fixture'), /stay inside the checkout/)
})

test('rowName expands file: relative to the checkout and keeps the query', () => {
  const distribution = new Distribution(validateManifest(valid(), 'fixture'), '/dist')
  const [plugin] = distribution.plugins
  assert.equal(
    distribution.rowName(plugin, plugin.rows[0]),
    `file:/dist/plugins/widget/lib/entry.js?jz=widget`,
  )
})

test('rowName leaves bare package names alone', () => {
  const distribution = new Distribution(validateManifest(valid(), 'fixture'), '/dist')
  const [plugin] = distribution.plugins
  assert.equal(distribution.rowName(plugin, { name: '@scope/pkg' }), '@scope/pkg')
})

test('describePlugin names repo, rev and subdirectory', () => {
  const plugin = validateManifest(valid(), 'fixture').plugins[0]
  assert.match(describePlugin(plugin), /^git:git@github\.com:example\/widget\.git:\.$/)
})

test('forProfile selects by assignment', () => {
  const raw = valid()
  raw.plugin[0].profiles = ['tui']
  const distribution = new Distribution(validateManifest(raw, 'fixture'), '/dist')
  assert.equal(distribution.forProfile('tui').length, 1)
  assert.equal(distribution.forProfile('web').length, 0)
})

test('readManifest reports a TOML error with the file name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jzdist-'))
  try {
    writeFileSync(join(dir, MANIFEST_NAME), 'source = [\n')
    assert.throws(() => Distribution.load(dir), (error) => error instanceof ManifestError && error.message.includes(MANIFEST_NAME))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('spliceBlock replaces the managed region and keeps surrounding text', () => {
  const before = 'a = 1\n\n# >>> dsh-plugins-jzdist: managed rows (dsh-jz sync rewrites this block) >>>\nold\n# <<< dsh-plugins-jzdist <<<\nz = 2\n'
  const after = spliceBlock(before, ['- insert:', '    - id: x'])
  assert.match(after, /a = 1/)
  assert.match(after, /z = 2/)
  assert.match(after, /- id: x/)
  assert.doesNotMatch(after, /old/)
  // Idempotent on the second pass.
  assert.equal(spliceBlock(after, ['- insert:', '    - id: x']), after)
})

test('spliceBlock on an empty manifest keeps a comment header', () => {
  const after = spliceBlock('[]\n', ['- insert:', '    - id: x'])
  assert.match(after, /managed rows/)
  assert.match(after, /- id: x/)
})

test('appending to a template layer drops its empty-array document', () => {
  const template = '# Your patch layer for this dsh profile.\n# overrides, disables, and insert lists.\n[]\n'
  assert.equal(isEmptyPatchLayer(template), true)
  const after = appendPatchBlock(template, '- insert:\n    - id: jz-dist\n')
  assert.doesNotMatch(after, /^\[\]$/m)
  assert.match(after, /# overrides, disables/)
  assert.match(after, /- id: jz-dist/)
})

test('appending to a layer with entries keeps them', () => {
  const text = '# header\n- id: llm-deepseek\n  config:\n    model: keep-me\n'
  assert.equal(isEmptyPatchLayer(text), false)
  const after = appendPatchBlock(text, '- insert:\n    - id: x\n')
  assert.match(after, /model: keep-me/)
  assert.match(after, /- id: x/)
})
