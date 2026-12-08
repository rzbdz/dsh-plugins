/**
 * `dsh-plugins-jzdist` — the in-process half of the distribution.
 *
 * Mounted by a profile (normally through the `dsh-jz` launcher), it reads the
 * distribution manifest from the repository, mounts every plugin the manifest
 * assigns to this profile through the Loader, and reports what it did through
 * the `jzDist` service and the `/jz` command.
 *
 * It never reinstalls anything. Source sync (clone, fetch, fast-forward) and
 * profile wiring happen in the `dsh-jz` CLI before the profile boots; this
 * plugin only mounts what the manifest says this profile gets, which keeps
 * startup free of network and package-manager work.
 *
 * A plugin that fails to import is reported and skipped: one broken fork does
 * not take the whole session down.
 *
 * @module dsh-plugins-jzdist
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Distribution } from './manifest.js'

export const name = 'dsh-plugins-jzdist'

/**
 * `loader` and `profileContext` are injected by the host; `commands` is
 * optional so the plugin also works in a context that has none.
 */
export const inject = ['loader', 'profileContext', 'commands']

export const VERSION = '0.1.0'

/**
 * Config defaults. The host validates a plugin `Config` through Schemastery;
 * a plain object is not one, so the plugin declares no schema and normalizes
 * the raw config here instead.
 */
export function configOf(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    home: typeof config.home === 'string' && config.home !== '' ? config.home : undefined,
    profiles: Array.isArray(config.profiles) ? config.profiles : undefined,
    dryRun: config.dryRun === true,
  }
}

/**
 * Read the manifest and return the plugins assigned to `profile`.
 * @param {string} home distribution root
 * @param {string} profile profile name
 */
export function selectPlugins(home, profile) {
  const distribution = Distribution.load(home)
  return { distribution, plugins: distribution.forProfile(profile) }
}

/**
 * The plugin entry point.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ home?: string, profiles?: string[], dryRun?: boolean }} [config]
 */
export function apply(ctx, rawConfig) {
  const config = configOf(rawConfig)
  const profile = ctx.profileContext?.name ?? 'unknown'
  const home = config.home ?? process.env.DSH_JZ_HOME ?? defaultHome(ctx)
  const profiles = config.profiles ?? [profile]
  const status = {
    version: VERSION,
    home,
    profile,
    mounted: [],
    skipped: [],
    errors: [],
  }

  ctx.provide('jzDist', status)

  if (profiles.includes(profile)) mountAll(ctx, status, config)
  registerCommand(ctx, status)
}

/** The distribution root when nothing is configured: the package's own repository. */
function defaultHome(ctx) {
  if (ctx.profileContext?.dir !== undefined) {
    // A profile wired by `dsh-jz` records the distribution in its manifest.
    try {
      const manifest = JSON.parse(readFileSync(join(ctx.profileContext.dir, 'package.json'), 'utf8'))
      if (typeof manifest.jzDist?.home === 'string') return manifest.jzDist.home
    } catch {
      // fall through
    }
  }
  return join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')
}

/**
 * Mount every plugin this profile gets, one Loader entry each.
 * A broken manifest, or a plugin that refuses to import, is recorded in
 * `status` rather than thrown, so the rest of the profile still boots.
 */
function mountAll(ctx, status, config) {
  let distribution
  try {
    distribution = Distribution.load(status.home)
  } catch (error) {
    status.errors.push({ plugin: '*', message: error instanceof Error ? error.message : String(error) })
    return
  }

  for (const plugin of distribution.forProfile(status.profile)) {
    for (const row of plugin.rows) {
      const rowName = row.source === '@installed' ? row.name : distribution.rowName(plugin, row)
      const id = `jz:${plugin.id}:${row.id}`
      if (config.dryRun === true) {
        status.mounted.push({ id, name: rowName, plugin: plugin.id, dryRun: true })
        continue
      }
      if (findEntry(ctx, row.id) !== undefined) {
        // The profile patch layer already declares this row; never mount a duplicate.
        status.skipped.push({ plugin: plugin.id, id: row.id, reason: 'already declared in the profile patch layer' })
        continue
      }
      try {
        // `loader.create` returns a promise for an async tree; a synchronous
        // tree returns one too, so both are awaited through the same route.
        const created = ctx.loader.create({ id, name: rowName, ...(row.config === undefined ? {} : { config: row.config }) })
        if (created instanceof Promise) {
          created.catch((error) => recordFailure(status, plugin, row, error))
        }
        status.mounted.push({ id, name: rowName, plugin: plugin.id })
      } catch (error) {
        recordFailure(status, plugin, row, error)
      }
    }
  }
}

function recordFailure(status, plugin, row, error) {
  status.mounted = status.mounted.filter((item) => item.id !== `jz:${plugin.id}:${row.id}`)
  status.errors.push({ plugin: plugin.id, row: row.id, message: error instanceof Error ? error.message : String(error) })
}

function findEntry(ctx, id) {
  for (const entry of ctx.loader.entries()) {
    if (entry.options.id === id && entry.fiber !== undefined) return entry
  }
  return undefined
}

function registerCommand(ctx, status) {
  ctx.effect(() => ctx.commands.register({
    definitionId: 'dsh-plugins-jzdist',
    name: 'jz',
    description: 'Show the dsh-plugins-jzdist status: distribution, mounted plugins, errors',
    handler: () => ({
      kind: 'text',
      text: formatStatus(status),
    }),
  }), 'dsh-plugins-jzdist: /jz command')
}

/** Render the service's status for a command handler or a CLI probe. */
export function formatStatus(status) {
  const lines = [
    `dsh-plugins-jzdist ${status.version}`,
    `distribution: ${status.home}`,
    `profile:      ${status.profile}`,
  ]
  if (status.mounted.length === 0) lines.push('mounted:      (none)')
  else {
    lines.push('mounted:')
    for (const item of status.mounted) lines.push(`  + ${item.plugin}  ${item.name}${item.dryRun === true ? '  (dry run)' : ''}`)
  }
  for (const item of status.skipped) lines.push(`  = ${item.plugin}  ${item.reason}`)
  for (const error of status.errors) lines.push(`  ! ${error.plugin}  ${error.message}`)
  return lines.join('\n')
}
