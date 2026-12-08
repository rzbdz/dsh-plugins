/**
 * Federation: one distribution includes the manifests of others.
 *
 * A `[[repo]]` entry names another distribution repository and the manifest
 * path inside it. `loadFederation` clones (or fetches) each repository under
 * `.repos/<id>/` and merges its plugins into the caller's set, prefixing every
 * included plugin id with `<repo-id>/` so two repositories may both ship a
 * plugin called `widget` without colliding.
 *
 * Included plugins keep their own `repo`/`path`/`rows`; only their id and
 * `originRepo` change. Paths in their rows are still resolved against *their*
 * own checkout directory, because every included plugin gets a slot under the
 * caller's `plugins/` too — the whole machine has one checkout tree, and the
 * included repository is just a manifest.
 *
 * @module dsh-plugins-jzdist/federation
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Distribution, ManifestError, readManifest } from './manifest.js'

/**
 * @typedef {object} FederationResult
 * @property {Distribution} distribution  the merged distribution
 * @property {object[]} repos            what each included repository contributed
 * @property {string[]} problems
 */

/**
 * Load a distribution and every manifest it includes.
 * @param {string} root distribution root
 * @param {{ fetch?: boolean, log?: (line: string) => void }} [options]
 * @returns {FederationResult}
 */
export function loadFederation(root, options = {}) {
  const log = options.log ?? (() => {})
  const base = Distribution.load(root)
  const problems = []
  const merged = [...base.plugins]
  const repos = []
  const seen = new Set([base.root])

  for (const repo of base.repos) {
    const checkout = join(base.reposDir, repo.id)
    try {
      ensureRepo(repo, checkout, options.fetch === true, log)
      const manifestPath = join(checkout, repo.path)
      const { manifest } = readManifest(manifestPath)
      if (seen.has(manifestPath)) {
        problems.push(`${repo.id}: manifest ${manifestPath} was already included; skipped`)
        continue
      }
      seen.add(manifestPath)
      if (manifest.repos.length > 0) problems.push(`${repo.id}: nested [[repo]] entries are not followed (one level of federation)`)
      let added = 0
      for (const plugin of manifest.plugins) {
        const id = `${repo.id}/${plugin.id}`
        if (merged.some((existing) => existing.id === id)) {
          problems.push(`${repo.id}: plugin "${plugin.id}" collides with an earlier "${id}"; skipped`)
          continue
        }
        merged.push({ ...plugin, id, originRepo: repo.id })
        added++
      }
      repos.push({ id: repo.id, url: repo.url, checkout, manifest: manifestPath, added })
    } catch (error) {
      problems.push(`${repo.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    distribution: new Distribution({ ...base.manifest, plugins: merged }, base.root),
    repos,
    problems,
  }
}

function ensureRepo(repo, checkout, fetch, log) {
  if (!existsSync(join(checkout, '.git'))) {
    if (!fetch) {
      // Discovery without network: skip repositories that were never cloned.
      if (!existsSync(checkout)) return
      throw new ManifestError(`${checkout} is not a git checkout`)
    }
    if (existsSync(checkout) && !existsSync(join(checkout, '.git'))) throw new ManifestError(`${checkout} exists and is not a git checkout`)
    log(`  + include ${repo.id}: clone ${repo.url}`)
    const clone = spawnSync('git', ['clone', '--quiet', ...(repo.rev === undefined ? [] : ['--branch', repo.rev]), repo.url, checkout], { encoding: 'utf8' })
    if (clone.status !== 0) throw new ManifestError(`clone failed: ${(clone.stderr || '').trim()}`)
    return
  }
  if (!fetch) return
  const before = revParse(checkout)
  const pull = spawnSync('git', ['-C', checkout, 'fetch', '--quiet', '--prune', 'origin'], { encoding: 'utf8' })
  if (pull.status !== 0) throw new ManifestError(`fetch failed: ${(pull.stderr || '').trim()}`)
  const target = repo.rev ?? 'origin/HEAD'
  const merge = spawnSync('git', ['-C', checkout, 'merge', '--ff-only', '--quiet', target], { encoding: 'utf8' })
  if (merge.status !== 0) throw new ManifestError(`cannot fast-forward to ${target}: ${(merge.stderr || '').trim()}`)
  const after = revParse(checkout)
  if (before !== after) log(`  + include ${repo.id}: ${before} -> ${after}`)
}

function revParse(dir) {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : '?'
}
