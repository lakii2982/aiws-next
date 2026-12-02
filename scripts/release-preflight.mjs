import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

import { compareVersions, parseVersion } from './release-index.mjs'

const usage = 'usage: release-preflight.mjs --tag vX.Y.Z --releases releases.json --market market.json'

function invariant(condition, message) {
  if (!condition) throw new Error(message)
}

function optionsOf(args) {
  const options = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    invariant(key?.startsWith('--') && args[index + 1], usage)
    options[key.slice(2)] = args[index + 1]
  }
  return options
}

function releaseHasInstallAssets(release) {
  const names = new Set((release.assets ?? []).map(asset => asset.name))
  return names.has('aiws-next.tgz') && names.has('SHA256SUMS')
}

function exactMarketCommit(market, version) {
  const entry = market.plugins?.find(item => item.name === 'aiws-next')
  const record = entry?.versions?.find(item => item.version === version)
  const commit = record?.source?.commit
  invariant(typeof commit === 'string' && /^[0-9a-f]{40}$/iu.test(commit),
    `market does not publish aiws-next@${version} with an immutable Git commit`)
  invariant(record.source?.type === 'git' && record.source?.url === 'https://github.com/lakii2982/aiws-next',
    `market source for aiws-next@${version} is not this repository`)
  return commit
}

export function baselineOf(tag, releases, market) {
  const target = parseVersion(tag)
  const candidates = releases
    .filter(release => !release.draft && !release.prerelease && releaseHasInstallAssets(release))
    .map(release => ({ release, version: parseVersion(release.tag_name) }))
    .filter(candidate => candidate.version.prerelease === undefined && compareVersions(candidate.version, target) < 0)
    .sort((left, right) => compareVersions(right.version, left.version))
  const selected = candidates[0]
  invariant(selected !== undefined,
    `no earlier published stable release with installation assets exists for ${tag}`)
  const version = selected.release.tag_name.slice(1)
  return { tag: selected.release.tag_name, version, commit: exactMarketCommit(market, version) }
}

async function main() {
  const options = optionsOf(process.argv.slice(2))
  const tag = options.tag
  invariant(typeof tag === 'string', usage)
  const releases = JSON.parse(await readFile(options.releases ?? '', 'utf8'))
  const market = JSON.parse(await readFile(options.market ?? '', 'utf8'))
  const values = Array.isArray(releases) ? releases.flat() : releases
  invariant(Array.isArray(values), 'releases must be a JSON array')
  process.stdout.write(`${JSON.stringify(baselineOf(tag, values, market))}\n`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
