/**
 * The distribution manifest: sources, federated repositories, plugins.
 *
 * Three levels, each optional beyond the first:
 *
 *   [source]        a place plugin packages live; supplies a default git remote
 *   [[repo]]        another distribution manifest to include (federation)
 *   [[plugin]]      one plugin: how to fetch it, which profiles get it, its rows
 *
 * The manifest lives in the repository, never in `~/.dsh`, so a fresh machine
 * needs one install command and one manifest read to reproduce a machine's
 * plugin set. Per-machine checkouts stay under `plugins/` and are gitignored.
 *
 * @module dsh-plugins-jzdist/manifest
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseToml, TomlError } from './toml.js'

/** Accepted `kind` values for a plugin entry. */
export const PLUGIN_KINDS = Object.freeze(['git', 'npm', 'tarball', 'zip'])

/** The manifest file name at a distribution root. */
export const MANIFEST_NAME = 'pluginlists.toml'

/** The directory, under a distribution root, holding distributed checkouts. */
export const PLUGINS_DIR_NAME = 'plugins'

/** The directory, under a distribution root, holding included repositories. */
export const REPOS_DIR_NAME = '.repos'

/**
 * @typedef {object} Row
 * @property {string} id        Loader entry id, inserted or patched by this row.
 * @property {string} name      Entry `name`: a package name, or a `file:` URL.
 * @property {'@self'|'@installed'} source
 * @property {object} [config]
 *
 * @typedef {object} Plugin
 * @property {string} id
 * @property {string} package
 * @property {'git'|'npm'|'tarball'|'zip'} kind
 * @property {string} source        The `[source]` id this plugin belongs to.
 * @property {string} [repo]
 * @property {string} [rev]
 * @property {string} path
 * @property {string} name          Directory name under plugins/.
 * @property {string[]} profiles
 * @property {Row[]} rows
 * @property {boolean} bundle
 * @property {boolean} enabled
 * @property {string} [origin]      Upstream source when this is a fork.
 * @property {string} [originRepo]  Id of the `[[repo]]` this came from, if any.
 *
 * @typedef {object} Source
 * @property {string} id
 * @property {string} name
 * @property {string} [url]
 * @property {string} [branch]
 * @property {string[]} [default_profiles]
 *
 * @typedef {object} Repo
 * @property {string} id
 * @property {string} [name]
 * @property {string} url
 * @property {string} [rev]
 * @property {string} path          Manifest path inside the repository.
 *
 * @typedef {object} Manifest
 * @property {Source[]} sources
 * @property {Repo[]} repos
 * @property {Plugin[]} plugins
 * @property {string} [origin]
 */

/** A manifest problem carrying the offending file or field. */
export class ManifestError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ManifestError'
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read and validate a manifest file.
 * @param {string} file absolute path to a `.toml` manifest.
 * @returns {{ manifest: Manifest, file: string }}
 */
export function readManifest(file) {
  const path = resolve(file)
  if (!existsSync(path)) throw new ManifestError(`no manifest at ${path}`)
  let parsed
  try {
    parsed = parseToml(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error instanceof TomlError) throw new ManifestError(`${path}: ${error.message}`)
    throw error
  }
  return { manifest: validateManifest(parsed, path), file: path }
}

/**
 * Validate a parsed manifest object.
 * @param {unknown} raw
 * @param {string} [origin] file name for messages.
 * @returns {Manifest}
 */
export function validateManifest(raw, origin = 'manifest') {
  const fail = (message) => { throw new ManifestError(`${origin}: ${message}`) }
  if (!isPlainObject(raw)) fail('the document must be a TOML table')

  const profiles = optionalStringArray(raw, 'profiles', 'manifest', fail)
  const keepRows = optionalBoolean(raw, 'keep_rows', 'manifest', fail)

  const sourcesRaw = raw.source === undefined ? [] : Array.isArray(raw.source) ? raw.source : [raw.source]
  const sources = sourcesRaw.map((entry, index) => validateSource(entry, `source[${index}]`, fail))
  if (sources.length === 0) fail('at least one [source] is required')
  const sourceIds = new Set()
  for (const source of sources) {
    if (sourceIds.has(source.id)) fail(`source id "${source.id}" is declared twice`)
    sourceIds.add(source.id)
  }

  const repos = (Array.isArray(raw.repo) ? raw.repo : []).map((entry, index) => validateRepo(entry, `repo[${index}]`, fail))
  const repoIds = new Set()
  for (const repo of repos) {
    if (repoIds.has(repo.id)) fail(`repo id "${repo.id}" is declared twice`)
    repoIds.add(repo.id)
  }

  const pluginList = Array.isArray(raw.plugin) ? raw.plugin : []
  if (pluginList.length === 0) fail('at least one [[plugin]] entry is required')

  const ids = new Set()
  const plugins = pluginList.map((entry, index) => {
    const where = `plugin[${index}]`
    if (!isPlainObject(entry)) fail(`${where} must be a table`)
    const id = requireString(entry, 'id', where, fail)
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) fail(`${where}.id "${id}" must be lowercase letters, digits, dot, dash or underscore`)
    if (ids.has(id)) fail(`${where}.id "${id}" is declared twice`)
    ids.add(id)

    const sourceId = optionalString(entry, 'source', where, fail) ?? sources[0].id
    const source = sources.find((candidate) => candidate.id === sourceId)
    if (source === undefined) fail(`${where}.source "${sourceId}" is not a declared [source]`)

    const kind = optionalString(entry, 'kind', where, fail) ?? 'git'
    if (!PLUGIN_KINDS.includes(kind)) fail(`${where}.kind "${kind}" must be one of ${PLUGIN_KINDS.join(', ')}`)

    const plugin = {
      id,
      kind,
      source: sourceId,
      package: optionalString(entry, 'package', where, fail) ?? id,
      name: optionalString(entry, 'name', where, fail) ?? id,
      profiles: optionalStringArray(entry, 'profiles', where, fail) ?? source.default_profiles ?? ['web'],
      rows: normalizeRows(entry.rows, where, fail),
      bundle: optionalBoolean(entry, 'bundle', where, fail) ?? false,
      enabled: optionalBoolean(entry, 'enabled', where, fail) ?? true,
      origin: optionalString(entry, 'origin', where, fail),
      originRepo: undefined,
      rev: optionalString(entry, 'rev', where, fail),
      path: optionalString(entry, 'path', where, fail) ?? '.',
      version: optionalString(entry, 'version', where, fail),
      url: optionalString(entry, 'url', where, fail),
      sha256: optionalString(entry, 'sha256', where, fail),
    }

    if (!/^[a-z0-9][a-z0-9._-]*$/.test(plugin.name)) fail(`${where}.name "${plugin.name}" must be a simple directory name`)
    if (plugin.path.includes('..')) fail(`${where}.path must stay inside the checkout`)

    if (kind === 'git') {
      plugin.repo = optionalString(entry, 'repo', where, fail) ?? source.url
      if (plugin.repo === undefined) fail(`${where} needs repo = "...", or a [source].url as its default remote`)
      if (plugin.rows.length === 0 && !plugin.bundle) fail(`${where} kind "git" needs rows = [...] or bundle = true`)
    } else if (kind === 'npm') {
      if (plugin.version === undefined) fail(`${where} kind "npm" needs version = "^1.2.3" (or "latest")`)
    } else if (kind === 'tarball' || kind === 'zip') {
      if (plugin.url === undefined) fail(`${where} kind "${kind}" needs url = "https://..."`)
    }

    return plugin
  })

  return { sources, repos, plugins, origin, profiles, keepRows }
}

function validateSource(entry, where, fail) {
  if (!isPlainObject(entry)) fail(`${where} must be a table`)
  const id = requireString(entry, 'id', where, fail)
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) fail(`${where}.id "${id}" must be a simple slug`)
  return {
    id,
    name: optionalString(entry, 'name', where, fail) ?? id,
    url: optionalString(entry, 'url', where, fail),
    branch: optionalString(entry, 'branch', where, fail),
    default_profiles: optionalStringArray(entry, 'default_profiles', where, fail),
  }
}

function validateRepo(entry, where, fail) {
  if (!isPlainObject(entry)) fail(`${where} must be a table`)
  return {
    id: requireString(entry, 'id', where, fail),
    name: optionalString(entry, 'name', where, fail),
    url: requireString(entry, 'url', where, fail),
    rev: optionalString(entry, 'rev', where, fail),
    path: optionalString(entry, 'path', where, fail) ?? MANIFEST_NAME,
  }
}

function requireString(table, key, where, fail) {
  const value = table[key]
  if (typeof value !== 'string' || value.trim() === '') fail(`${where}.${key} must be a non-empty string`)
  return value
}

function optionalString(table, key, where, fail) {
  const value = table[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') fail(`${where}.${key} must be a non-empty string when present`)
  return value
}

function optionalBoolean(table, key, where, fail) {
  const value = table[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') fail(`${where}.${key} must be true or false`)
  return value
}

function optionalStringArray(table, key, where, fail) {
  const value = table[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === 'string' && item.trim() !== '')) {
    fail(`${where}.${key} must be a non-empty array of strings`)
  }
  return value
}

function normalizeRows(rows, where, fail) {
  if (rows === undefined) return []
  if (!Array.isArray(rows) || rows.length === 0) fail(`${where}.rows must be a non-empty array of tables`)
  return rows.map((row, index) => {
    const at = `${where}.rows[${index}]`
    if (!isPlainObject(row)) fail(`${at} must be a table`)
    const id = requireString(row, 'id', at, fail)
    const name = requireString(row, 'name', at, fail)
    const source = optionalString(row, 'source', at, fail) ?? '@self'
    if (source !== '@self' && source !== '@installed') fail(`${at}.source must be "@self" or "@installed"`)
    if (row.config !== undefined && !isPlainObject(row.config)) fail(`${at}.config must be a table`)
    return { id, name, source, ...(row.config === undefined ? {} : { config: row.config }) }
  })
}

/** A distribution rooted at a directory holding `pluginlists.toml`. */
export class Distribution {
  /**
   * @param {Manifest} manifest
   * @param {string} root  directory holding `pluginlists.toml`.
   */
  constructor(manifest, root) {
    this.manifest = manifest
    this.root = resolve(root)
    this.plugins = manifest.plugins
    this.repos = manifest.repos
    this.sources = manifest.sources
    /** Profiles the distribution restores, in order. */
    this.declaredProfiles = manifest.profiles
    /** Force static rows even in a profile that carries the distribution plugin. */
    this.keepRows = manifest.keepRows === true
  }

  /** Load one distribution; included repositories are loaded by federation.js. */
  static load(root) {
    const { manifest, file } = readManifest(join(root, MANIFEST_NAME))
    return new Distribution(manifest, dirname(file))
  }

  get source() { return this.sources[0] }

  /** Machine-local checkout root for plugin packages. */
  get pluginsDir() { return join(this.root, PLUGINS_DIR_NAME) }

  /** Machine-local checkout root for included distribution repositories. */
  get reposDir() { return join(this.root, REPOS_DIR_NAME) }

  /** Absolute directory a git plugin's checkout occupies. */
  checkoutDir(plugin) { return join(this.pluginsDir, plugin.name) }

  /** Absolute `--prefix` path for an npm plugin. */
  npmDir(plugin) { return join(this.pluginsDir, plugin.name) }

  /** Source record a plugin belongs to. */
  sourceOf(plugin) { return this.sources.find((source) => source.id === plugin.source) }

  /**
   * The module spec a loader row should use for a git plugin.
   *
   * A row's `name` may be written as a `file:`/`link:` path relative to the
   * checkout directory; it is expanded here, keeping any `?jz=<id>` query,
   * which gives the module a fresh identity after a fork or reinstall. A bare
   * package name is returned untouched: linked checkouts resolve the package's
   * own entry through the profile.
   */
  rowName(plugin, row) {
    if (!/^(file|link):/.test(row.name)) return row.name
    return row.name.replace(/^(file|link):(.*)$/, (_m, scheme, rest) => `${scheme}:${resolve(this.checkoutDir(plugin), rest)}`)
  }

  /** Selected plugin by id. */
  plugin(id) {
    const found = this.plugins.find((plugin) => plugin.id === id)
    if (found === undefined) throw new ManifestError(`no plugin "${id}" in ${MANIFEST_NAME}; known: ${this.plugins.map((p) => p.id).join(', ')}`)
    return found
  }

  /** Plugins that apply to a profile, in manifest order. */
  forProfile(profile) {
    return this.plugins.filter((plugin) => plugin.profiles.includes(profile))
  }

  /** Every profile the distribution touches: declared first, then per-plugin. */
  profiles() {
    const declared = this.declaredProfiles ?? []
    return [...new Set([...declared, ...this.plugins.flatMap((plugin) => plugin.profiles)])]
  }
}

/** Render a plugin's source for CLI output and diagnostics. */
export function describePlugin(plugin) {
  const where = plugin.originRepo === undefined ? '' : `@${plugin.originRepo}`
  if (plugin.kind === 'git') return `${where}git:${plugin.repo}${plugin.rev ? `#${plugin.rev}` : ''}:${plugin.path}`
  if (plugin.kind === 'npm') return `${where}npm:${plugin.package}@${plugin.version}`
  return `${where}${plugin.kind}:${plugin.url}`
}
