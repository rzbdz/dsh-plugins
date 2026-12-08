/**
 * A strict parser for the TOML subset this distribution's manifests use.
 *
 * The subset is deliberately small so the manifest stays a plain, hand-edited
 * file with no dependency chain behind it:
 *
 *   - comments            # to end of line (outside strings)
 *   - tables              [table] and [table.sub]
 *   - arrays of tables    [[plugin]], [[plugin.rows]]
 *   - bare and dotted keys `key = value`, `a.b = value`
 *   - strings             basic "..." with escapes, literal '...'
 *   - numbers             integers, floats, `_` separators, +- signs
 *   - booleans            true / false
 *   - arrays              [a, b] across lines, trailing comma allowed
 *   - inline tables       { a = 1, b = "x" }
 *
 * Anything outside the subset is an error with a line number, never a silent
 * guess. That keeps a typo in a manifest from quietly changing what gets
 * installed.
 *
 * @module dsh-plugins-jzdist/toml
 */

class TomlError extends Error {
  constructor(message, line) {
    super(line === undefined ? message : `${message} (line ${line})`)
    this.name = 'TomlError'
    this.line = line
  }
}

/** Parse a TOML document into a plain object. */
export function parseToml(text) {
  return new Parser(text).parse()
}

class Parser {
  constructor(text) {
    this.text = text.replace(/^﻿/, '')
    this.pos = 0
    this.line = 1
    this.root = {}
    this.current = this.root
    // Tables created explicitly by a [header]; redefining one is an error.
    this.defined = new Set([''])
    this.arrayTables = new Set()
  }

  parse() {
    while (this.pos < this.text.length) {
      this.skipBlank()
      if (this.pos >= this.text.length) break
      const ch = this.text[this.pos]
      if (ch === '[') this.parseHeader()
      else this.parseKeyValue(this.current)
    }
    return this.root
  }

  skipBlank() {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]
      if (ch === ' ' || ch === '\t' || ch === '\r') this.pos++
      else if (ch === '\n') { this.pos++; this.line++ }
      else if (ch === '#') {
        while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos++
      } else break
    }
  }

  error(message, line = this.line) {
    throw new TomlError(message, line)
  }

  /** Read one key segment: bare `a_b-1` or quoted string. */
  readKeySegment() {
    this.skipInlineSpace()
    const ch = this.text[this.pos]
    if (ch === '"' || ch === "'") return this.readString()
    const start = this.pos
    while (this.pos < this.text.length && /[A-Za-z0-9_-]/.test(this.text[this.pos])) this.pos++
    if (this.pos === start) this.error('expected a key')
    return this.text.slice(start, this.pos)
  }

  /** Read a dotted key path as an array of segments. */
  readKeyPath() {
    const parts = [this.readKeySegment()]
    for (;;) {
      this.skipInlineSpace()
      if (this.text[this.pos] !== '.') break
      this.pos++
      parts.push(this.readKeySegment())
    }
    return parts
  }

  skipInlineSpace() {
    while (this.pos < this.text.length && (this.text[this.pos] === ' ' || this.text[this.pos] === '\t')) this.pos++
  }

  expectNewlineOrEnd() {
    this.skipInlineSpace()
    if (this.pos >= this.text.length) return
    if (this.text[this.pos] === '#') {
      while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos++
    }
    if (this.pos >= this.text.length) return
    if (this.text[this.pos] === '\r') this.pos++
    if (this.text[this.pos] !== '\n') this.error('unexpected content after value')
    this.pos++
    this.line++
  }

  parseHeader() {
    const line = this.line
    this.pos++ // [
    let isArray = false
    if (this.text[this.pos] === '[') { isArray = true; this.pos++ }
    const path = this.readKeyPath()
    this.skipInlineSpace()
    if (this.text[this.pos] !== ']') this.error('expected "]" to close a table header')
    this.pos++
    if (isArray) {
      if (this.text[this.pos] !== ']') this.error('expected "]]" to close an array-of-tables header')
      this.pos++
    }
    this.expectNewlineOrEnd()

    let container = this.root
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i]
      if (!(key in container)) container[key] = {}
      else if (!isPlainObject(container[key]) && !Array.isArray(container[key])) {
        this.error(`key "${key}" is not a table`, line)
      } else if (Array.isArray(container[key])) {
        container = container[key][container[key].length - 1]
        continue
      }
      container = container[key]
    }
    const last = path[path.length - 1]
    if (isArray) {
      if (last in container && !Array.isArray(container[last])) this.error(`key "${path.join('.')}" is not an array of tables`, line)
      if (!Array.isArray(container[last])) container[last] = []
      const table = {}
      container[last].push(table)
      this.current = table
    } else {
      const id = path.join('.')
      if (this.defined.has(id) && isPlainObject(container[last])) this.error(`table [${id}] is defined twice`, line)
      if (!(last in container)) container[last] = {}
      else if (!isPlainObject(container[last])) this.error(`key "${id}" is not a table`, line)
      this.defined.add(id)
      this.current = container[last]
    }
  }

  parseKeyValue(table) {
    const line = this.line
    const path = this.readKeyPath()
    this.skipInlineSpace()
    if (this.text[this.pos] !== '=') this.error('expected "=" after a key')
    this.pos++
    this.skipInlineSpace()
    const value = this.readValue()
    this.expectNewlineOrEnd()

    let target = table
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i]
      if (!(key in target)) target[key] = {}
      else if (!isPlainObject(target[key])) this.error(`key "${path.slice(0, i + 1).join('.')}" is not a table`, line)
      target = target[key]
    }
    const last = path[path.length - 1]
    if (last in target) this.error(`key "${path.join('.')}" is defined twice`, line)
    target[last] = value
  }

  readValue() {
    const ch = this.text[this.pos]
    if (ch === '"' || ch === "'") return this.readString()
    if (ch === '[') return this.readArray()
    if (ch === '{') return this.readInlineTable()
    if (ch === 't' || ch === 'f') return this.readBoolean()
    return this.readNumberOrDate()
  }

  readString() {
    const quote = this.text[this.pos]
    const triple = this.text.slice(this.pos, this.pos + 3) === quote.repeat(3)
    if (triple) return this.readMultilineString(quote)
    this.pos++
    let out = ''
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]
      if (ch === '\n') this.error('unterminated string')
      if (ch === quote) { this.pos++; return out }
      if (quote === '"' && ch === '\\') { out += this.readEscape(); continue }
      out += ch
      this.pos++
    }
    this.error('unterminated string')
  }

  readMultilineString(quote) {
    this.pos += 3
    if (this.text[this.pos] === '\n') { this.pos++; this.line++ }
    let out = ''
    while (this.pos < this.text.length) {
      if (this.text.slice(this.pos, this.pos + 3) === quote.repeat(3)) {
        this.pos += 3
        // Up to two extra quote characters may close a multiline string.
        while (this.text[this.pos] === quote && out.length >= 0) {
          out += quote
          this.pos++
          if (out.length > 0 && this.text.slice(this.pos - 3, this.pos + 1) !== quote.repeat(4)) break
        }
        return out
      }
      const ch = this.text[this.pos]
      if (quote === '"' && ch === '\\') { out += this.readEscape(); continue }
      if (ch === '\n') this.line++
      out += ch
      this.pos++
    }
    this.error('unterminated multiline string')
  }

  readEscape() {
    this.pos++ // backslash
    const ch = this.text[this.pos]
    const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' }
    if (ch in simple) { this.pos++; return simple[ch] }
    if (ch === 'u' || ch === 'U') {
      const len = ch === 'u' ? 4 : 8
      const hex = this.text.slice(this.pos + 1, this.pos + 1 + len)
      if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== len) this.error('invalid unicode escape')
      this.pos += 1 + len
      return String.fromCodePoint(parseInt(hex, 16))
    }
    this.error(`invalid escape "\\${ch}"`)
  }

  readBoolean() {
    if (this.text.startsWith('true', this.pos)) { this.pos += 4; return true }
    if (this.text.startsWith('false', this.pos)) { this.pos += 5; return false }
    this.error('invalid value')
  }

  readNumberOrDate() {
    const start = this.pos
    while (this.pos < this.text.length && /[0-9A-Za-z_+\-.:]/.test(this.text[this.pos])) this.pos++
    const raw = this.text.slice(start, this.pos)
    if (raw === '') this.error('expected a value')
    if (/^[+-]?(\d[\d_]*)$/.test(raw)) return Number(raw.replace(/_/g, ''))
    if (/^[+-]?(\d[\d_]*)?\.\d[\d_]*([eE][+-]?\d+)?$/.test(raw) || /^[+-]?\d[\d_]*[eE][+-]?\d+$/.test(raw)) {
      return Number(raw.replace(/_/g, ''))
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(raw) || /^\d{2}:\d{2}:\d{2}/.test(raw)) return raw
    this.error(`unparseable value "${raw}"`)
  }

  readArray() {
    this.pos++ // [
    const out = []
    for (;;) {
      this.skipBlank()
      if (this.pos >= this.text.length) this.error('unterminated array')
      if (this.text[this.pos] === ']') { this.pos++; return out }
      out.push(this.readValue())
      this.skipBlank()
      if (this.text[this.pos] === ',') { this.pos++; continue }
      if (this.text[this.pos] === ']') { this.pos++; return out }
      this.error('expected "," or "]" in an array')
    }
  }

  readInlineTable() {
    this.pos++ // {
    const out = {}
    for (;;) {
      this.skipInlineSpace()
      if (this.pos >= this.text.length) this.error('unterminated inline table')
      if (this.text[this.pos] === '}') { this.pos++; return out }
      const path = this.readKeyPath()
      this.skipInlineSpace()
      if (this.text[this.pos] !== '=') this.error('expected "=" in an inline table')
      this.pos++
      this.skipInlineSpace()
      const value = this.readValue()
      let target = out
      for (let i = 0; i < path.length - 1; i++) {
        const key = path[i]
        if (!(key in target)) target[key] = {}
        else if (!isPlainObject(target[key])) this.error(`key "${key}" is not a table`)
        target = target[key]
      }
      target[path[path.length - 1]] = value
      this.skipInlineSpace()
      if (this.text[this.pos] === ',') { this.pos++; continue }
      if (this.text[this.pos] === '}') { this.pos++; return out }
      this.error('expected "," or "}" in an inline table')
    }
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export { TomlError }
