import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseToml, TomlError } from '../src/toml.js'

test('parses tables, arrays of tables, inline tables and dotted keys', () => {
  const doc = parseToml(`
[source]
id = "jzdist"
default_profiles = ["web", "tui"]

[[plugin]]
id = "a"
rows = [
  { id = "x", name = "file:./x.js", config = { n = 1, on = true } },
]

[[plugin]]
id = "b"
name = 'literal\\path'
nested.deep = 3
`)
  assert.deepEqual(doc.source, { id: 'jzdist', default_profiles: ['web', 'tui'] })
  assert.equal(doc.plugin.length, 2)
  assert.deepEqual(doc.plugin[0].rows[0], { id: 'x', name: 'file:./x.js', config: { n: 1, on: true } })
  assert.equal(doc.plugin[1].name, 'literal\\path')
  assert.equal(doc.plugin[1].nested.deep, 3)
})

test('multiline strings, escapes and numbers', () => {
  const doc = parseToml(`
a = "line\\nbreak"
b = 1_000
c = -2.5e3
d = """
  block
"""
`)
  assert.equal(doc.a, 'line\nbreak')
  assert.equal(doc.b, 1000)
  assert.equal(doc.c, -2500)
  assert.match(doc.d, /block/)
})

test('comments inside arrays and trailing commas', () => {
  const doc = parseToml(`
list = [
  "a", # first
  "b",
]
`)
  assert.deepEqual(doc.list, ['a', 'b'])
})

test('rejects a duplicate key with a line number', () => {
  assert.throws(() => parseToml('a = 1\na = 2\n'), (error) => error instanceof TomlError && error.line === 2)
})

test('rejects an unknown value', () => {
  assert.throws(() => parseToml('a = nope\n'), TomlError)
})

test('rejects an unclosed array', () => {
  assert.throws(() => parseToml('a = [1, 2\n'), TomlError)
})
