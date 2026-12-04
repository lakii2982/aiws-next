import { execFile as execFileCallback } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { boot, initProfile, loadProfileDirectory, readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { PluginManager } from '@deepseek-ai/dsh-plugin-manager'
import PluginMarket from '@deepseek-ai/dsh-plugin-market'

import { compareVersions, updateMarketIndex } from './release-index.mjs'

const repository = 'lakii2982/aiws-next'
const repoURL = 'https://github.com/' + repository
const execFile = promisify(execFileCallback)
const commitPattern = /^[0-9a-f]{40}$/iu
const componentProbe = fileURLToPath(new URL('./verify-packed-components.py', import.meta.url))
const componentArtifacts = [
  'components/core/run.mjs',
  'components/core/engine/requirements.lock',
  'components/core/engine/aiws/mcp_server.py',
  'components/core/engine/aiws/remote_store.py',
  'components/agent-bridge/server/bridge.mjs',
  'components/agent-bridge/server/runner.mjs',
  'components/agent-bridge/server/lib/acp.mjs',
  'components/agent-bridge/server/lib/codex-app.mjs',
]

function fail(message) {
  throw new Error(`DSH upgrade verification failed: ${message}`)
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

function manifestWithoutTarget(manifest, packageName) {
  const result = structuredClone(manifest)
  delete result.dependencies?.[packageName]
  return result
}

async function inspect(profile, packageName, expectedCommit) {
  const manifest = await readJson(join(profile, 'package.json'))
  const installed = await readJson(join(profile, 'node_modules', packageName, 'package.json'))
  const lock = await readFile(join(profile, 'pnpm-lock.yaml'), 'utf8')
  const expected = expectedCommit.toLowerCase()
  if (!String(manifest.dependencies?.[packageName] ?? '').toLowerCase().includes(expected)) {
    fail(`profile manifest does not pin ${packageName} to ${expectedCommit}`)
  }
  const importer = new RegExp(`^ {6}${packageName}:\\n(?:^ {8}.*\\n?)+`, 'mu').exec(lock)?.[0].toLowerCase()
  for (const key of ['specifier', 'version']) {
    const line = importer?.split('\n').find(value => value.trimStart().startsWith(key + ':'))
    if (!line?.includes(expected)) fail(`lock importer ${packageName}.${key} does not resolve to ${expectedCommit}`)
  }
  return { manifest, installed }
}

async function assertReleaseArtifacts(root, commit, files) {
  for (const file of files) {
    const installed = await readFile(join(root, file))
    const { stdout } = await execFile('git', ['show', `${commit}:${file}`], { cwd: process.cwd(), encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
    if (!installed.equals(stdout)) fail(`installed ${file} differs from candidate commit ${commit}`)
  }
}

async function assertInstalledComponents(root, commit, manifest, cwd) {
  const { stdout } = await execFile('git', ['ls-tree', '--name-only', commit, '--', 'components'])
  if (!stdout.trim() && !manifest.files?.some(file => file.startsWith('components/'))) return
  await assertReleaseArtifacts(root, commit, componentArtifacts)
  const python = process.env.AIWS_NEXT_PYTHON || 'python3'
  try {
    const { stdout: passed } = await execFile(python, [componentProbe, '--installed', root], { cwd, timeout: 150_000 })
    process.stdout.write(passed)
  } catch (error) {
    fail(`installed component probe failed: ${error.stderr || error.message}`)
  }
}

async function candidatePackage(commit) {
  try {
    const { stdout } = await execFile('git', ['show', `${commit}:package.json`], { cwd: process.cwd(), encoding: 'utf8' })
    return JSON.parse(stdout)
  } catch (error) {
    fail(`could not read candidate package.json at ${commit}; checkout must fetch its complete commit history: ${error.message}`)
  }
}

async function temporaryMarket(candidate, commit) {
  // Use the index that desktop users subscribe to and the same builder as the publisher.
  const { stdout } = await execFile('git', ['show', 'refs/remotes/origin/market:index.json'], { encoding: 'utf8' })
  const { index: staged } = updateMarketIndex(JSON.parse(stdout), {
    package: candidate, repository, commit, publishedAt: new Date().toISOString(),
  })
  const index = JSON.stringify(staged)
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(index) })
    response.end(index)
  })
  await new Promise((resolveServer, rejectServer) => {
    server.once('error', rejectServer)
    server.listen(0, '127.0.0.1', resolveServer)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') fail('temporary plugin market did not bind a TCP port')
  return { url: `http://127.0.0.1:${address.port}/index.json`, close: () => new Promise(resolveServer => server.close(resolveServer)) }
}

function profileContext(profile, sandbox, anchor) {
  return {
    name: 'upgrade-gate', dir: profile, patchPath: join(profile, 'cordis.patch.yml'), installAnchor: anchor,
    cwd: profile, home: sandbox, startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  }
}

async function bootHost(profile, sandbox, anchor, marketUrl) {
  await initProfile(profile, ['core'])
  const core = join(profile, 'node_modules', 'core')
  await mkdir(core, { recursive: true })
  await writeFile(join(core, 'package.json'), '{"name":"core","version":"1.0.0","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}\n')
  await writeFile(join(core, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'manager', name: 'cordis:manager', config: {} }, { id: 'market', name: 'cordis:market', config: { indexes: [marketUrl] } }] }]) + '\n')
  await writeFile(join(profile, 'cordis.yml'), '[]\n')
  const context = profileContext(profile, sandbox, anchor)
  context.startedBundles = loadProfileDirectory('upgrade-gate', profile, anchor).layers.map(layer => layer.packageName)
  return await boot('upgrade-gate', join(profile, 'cordis.yml'), readProfilePatches('upgrade-gate', context), inner => {
    inner.provide('appReady', { onReady: listener => { listener(); return () => {} } })
    inner.provide('profileContext', context)
    inner.loader.builtins.manager = PluginManager
    inner.loader.builtins.market = PluginMarket
  })
}

async function main() {
  const { values: { from, to } } = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string' } } })
  if (!commitPattern.test(from) || !commitPattern.test(to) || from === to) {
    fail('provide two distinct full Git SHAs using --from and --to')
  }
  const sandbox = await mkdtemp(join(tmpdir(), 'aiws-next-dsh-upgrade-'))
  const profile = join(sandbox, 'profiles', 'upgrade-gate')
  const anchor = join(sandbox, 'dsh-installation.json')
  const installedRoot = join(profile, 'node_modules', 'aiws-next')
  const pluginArtifacts = ['lib/index.js', 'lib/client.js', 'lib/index.d.ts', 'cordis.patch.yml']
  const previousPatch = ['cordis.patch.yml', 'cordis.yml']

  try {
    const candidate = await candidatePackage(to)
    if (candidate.name !== 'aiws-next') fail(`candidate package name is ${String(candidate.name)}`)
    await writeFile(anchor, '{"name":"dsh-installation","dependencies":{}}\n')
    const index = await temporaryMarket(candidate, to)
    let ctx
    try {
      ctx = await bootHost(profile, sandbox, anchor, index.url)
      const installed = await ctx.pluginManager.installBundle(`git+${repoURL}#${from}`, { enabled: true })
      if (!installed.changed || installed.application === 'failed') fail(`PluginManager could not install the released baseline: ${JSON.stringify(installed)}`)
      const before = await inspect(profile, 'aiws-next', from)
      const baseline = await candidatePackage(from)
      if (before.installed.version !== baseline.version) fail('installed baseline version does not match its release')
      await assertReleaseArtifacts(installedRoot, from, pluginArtifacts)
      await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
        { id: 'aiws-next', config: { workspaceRoot: join(sandbox, 'office-workspace') } },
      ]))
      const patches = await Promise.all(previousPatch.map(file => readFile(join(profile, file))))
      const listing = await ctx.pluginMarket.search(index.url, { offset: 0, limit: 20, sort: { kind: 'index' }, refresh: true })
      const entry = listing.entries.find(item => item.name === 'aiws-next')
      const target = entry?.versions.find(version => version.version === candidate.version)
      // Discover also offers prereleases on individual version rows when the stable default is already installed.
      if (entry?.installation.installedVersion !== baseline.version || target?.update !== true || !target.compatibility.compatible) {
        fail('Discover did not offer the candidate as a compatible same-origin update')
      }
      const update = await ctx.pluginManager.updateBundle('aiws-next', target.version, { spec: target.install.spec })
      if (!update.result.changed || update.result.application === 'failed') fail(`PluginManager rejected the Discover update: ${JSON.stringify(update)}`)
      const after = await inspect(profile, 'aiws-next', to)
      if (after.installed.version !== candidate.version) fail(`installed version ${after.installed.version} differs from candidate ${candidate.version}`)
      await assertReleaseArtifacts(installedRoot, to, pluginArtifacts)
      if (compareVersions(after.installed.version, before.installed.version) <= 0) fail(`candidate ${after.installed.version} is not newer than installed ${before.installed.version}`)
      if (JSON.stringify(manifestWithoutTarget(before.manifest, 'aiws-next')) !== JSON.stringify(manifestWithoutTarget(after.manifest, 'aiws-next'))) fail('the upgrade changed profile dependencies outside aiws-next')
      for (let position = 0; position < previousPatch.length; position += 1) {
        const current = await readFile(join(profile, previousPatch[position]))
        if (!current.equals(patches[position])) fail(`the upgrade changed ${previousPatch[position]}`)
      }
      await assertInstalledComponents(installedRoot, to, candidate, sandbox)
      process.stdout.write(`DSH Git upgrade verified: aiws-next ${before.installed.version} -> ${after.installed.version}\n`)
    } finally {
      try { await ctx?.fiber.dispose() } finally { await index.close() }
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error.stack ?? error.message)
  process.exitCode = 1
})
