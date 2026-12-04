import { execFile as execFileCallback } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
const usage = 'usage: release-index.mjs update --tag vX.Y.Z --commit SHA --published-at ISO --repository owner/repo | should-latest --tag vX.Y.Z --releases releases.json'

function invariant(condition, message) {
  if (!condition) throw new Error(message)
}

export function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value)
  if (!match) throw new Error(`invalid release version: ${value}`)
  return { raw: match[0], major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] }
}

export function compareVersions(left, right) {
  const a = typeof left === 'string' ? parseVersion(left) : left
  const b = typeof right === 'string' ? parseVersion(right) : right
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  if (!a.prerelease || !b.prerelease) return a.prerelease ? -1 : b.prerelease ? 1 : 0
  const pieces = value => value.split('.').map(item => /^\d+$/u.test(item) ? Number(item) : item)
  const aa = pieces(a.prerelease)
  const bb = pieces(b.prerelease)
  for (let i = 0; i < Math.max(aa.length, bb.length); i += 1) {
    if (aa[i] === undefined) return -1
    if (bb[i] === undefined) return 1
    if (aa[i] === bb[i]) continue
    if (typeof aa[i] === 'number' && typeof bb[i] !== 'number') return -1
    if (typeof aa[i] !== 'number' && typeof bb[i] === 'number') return 1
    return aa[i] > bb[i] ? 1 : -1
  }
  return 0
}

export function shouldMakeLatest(tag, releases) {
  const candidate = parseVersion(tag)
  if (candidate.prerelease) return false
  return !releases.some(release => {
    if (release.draft || release.prerelease || release.tag_name === tag) return false
    try { return compareVersions(release.tag_name, candidate) > 0 } catch { return false }
  })
}

export function updateMarketIndex(existing, metadata) {
  invariant(existing && existing.format === 1 && Array.isArray(existing.plugins), 'market/index.json must be a format:1 plugin index')
  const plugins = structuredClone(existing.plugins)
  const packageName = metadata.package.name
  let entry = plugins.find(item => item.name === packageName)
  if (!entry) {
    entry = {
      name: packageName,
      title: 'AI Workspace NEXT',
      author: 'AI Workspace NEXT contributors',
      homepage: `https://github.com/${metadata.repository}`,
      repository: { url: `https://github.com/${metadata.repository}` },
      metadata: {},
      versions: [],
    }
    plugins.push(entry)
  }
  invariant(Array.isArray(entry.versions), `market package ${packageName} has invalid versions`)
  const version = metadata.package.version
  const source = { type: 'git', url: `https://github.com/${metadata.repository}`, commit: metadata.commit }
  const publishTimestamp = Math.floor(Date.parse(metadata.publishedAt) / 1_000)
  invariant(Number.isInteger(publishTimestamp) && publishTimestamp >= 0, 'published-at must produce Unix seconds')
  const next = { version, publishTimestamp, source, engines: metadata.package.engines }
  const prior = entry.versions.find(item => item.version === version)
  if (prior) {
    invariant(prior.source?.url === source.url && prior.source?.commit === source.commit,
      `market already records ${packageName}@${version} from a different immutable tag commit`)
    return { changed: false, index: existing }
  }
  entry.versions.push(next)
  entry.versions.sort((a, b) => compareVersions(b.version, a.version))
  plugins.sort((a, b) => a.name.localeCompare(b.name))
  return { changed: true, index: { ...existing, plugins } }
}

async function git(args, options = {}) {
  return execFile('git', args, { ...options, encoding: 'utf8' })
}

async function branchExists(repository, branch) {
  try {
    await git(['ls-remote', '--exit-code', '--heads', repository, branch])
    return true
  } catch (error) {
    if (error.code === 2) return false
    throw error
  }
}

async function update(args) {
  const options = readOptions(args)
  const tag = required(options, 'tag')
  const commit = required(options, 'commit')
  const publishedAt = required(options, 'published-at')
  const repository = required(options, 'repository')
  invariant(/^[0-9a-f]{40}$/iu.test(commit), 'commit must be a full Git SHA')
  invariant(tag.startsWith('v'), 'tag must begin with v')
  invariant(!Number.isNaN(Date.parse(publishedAt)), 'published-at must be ISO-8601')
  const root = resolve(options.cwd ?? process.cwd())
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  invariant(tag === `v${packageJson.version}`, 'tag must exactly equal v + package.json version')

  const remote = 'origin'
  const branch = 'market'
  const exists = await branchExists(remote, branch)
  if (exists) await git(['fetch', '--no-tags', remote, `${branch}:refs/remotes/${remote}/${branch}`], { cwd: root })
  const temporary = await mkdtemp(join(tmpdir(), 'aiws-next-market-'))
  const worktree = join(temporary, 'market')
  try {
    if (exists) {
      await git(['worktree', 'add', '--detach', worktree, `${remote}/${branch}`], { cwd: root })
    } else {
      await git(['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: root })
      await git(['checkout', '--orphan', branch], { cwd: worktree })
      await git(['rm', '-rf', '.'], { cwd: worktree })
    }
    const path = join(worktree, 'index.json')
    let existing = {
      format: 1,
      title: 'AI Workspace NEXT Plugin Market',
      description: 'Published AI Workspace NEXT plugin releases.',
      metadata: {},
      plugins: [],
    }
    try { existing = JSON.parse(await readFile(path, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const result = updateMarketIndex(existing, { package: packageJson, tag, commit, publishedAt, repository })
    if (!result.changed) return
    await writeFile(path, JSON.stringify(result.index, null, 2) + '\n')
    await git(['add', 'index.json'], { cwd: worktree })
    await git(['config', 'user.name', 'github-actions[bot]'], { cwd: worktree })
    await git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], { cwd: worktree })
    await git(['commit', '-m', `market: add ${packageJson.name}@${packageJson.version}`], { cwd: worktree })
    await git(['push', remote, `HEAD:refs/heads/${branch}`], { cwd: worktree })
  } finally {
    await git(['worktree', 'remove', '--force', worktree], { cwd: root }).catch(() => undefined)
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function readOptions(args, help = usage) {
  const options = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    invariant(key?.startsWith('--') && args[index + 1], help)
    options[key.slice(2)] = args[index + 1]
  }
  return options
}

function required(options, key) {
  const value = options[key]
  invariant(typeof value === 'string' && value.length > 0, `missing --${key}`)
  return value
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'update') return update(args)
  if (command === 'should-latest') {
    const options = readOptions(args)
    const parsed = JSON.parse(await readFile(required(options, 'releases'), 'utf8'))
    const releases = Array.isArray(parsed) ? parsed.flat() : parsed
    invariant(Array.isArray(releases), 'releases must be a JSON array')
    process.stdout.write(shouldMakeLatest(required(options, 'tag'), releases) ? 'true\n' : 'false\n')
    return
  }
  throw new Error(usage)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
