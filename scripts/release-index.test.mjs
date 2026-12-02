import assert from 'node:assert/strict'
import test from 'node:test'
import { compareVersions, shouldMakeLatest, updateMarketIndex } from './release-index.mjs'

test('orders stable and prerelease semantic versions', () => {
  assert.ok(compareVersions('0.3.0', '0.3.0-rc.12') > 0)
  assert.ok(compareVersions('0.3.0-rc.12', '0.3.0-rc.2') > 0)
  assert.ok(compareVersions('0.4.0', '0.3.9') > 0)
})

test('does not let an older stable retry replace latest', () => {
  assert.equal(shouldMakeLatest('v0.3.0', [{ tag_name: 'v0.4.0', draft: false, prerelease: false }]), false)
  assert.equal(shouldMakeLatest('v0.4.0', [{ tag_name: 'v0.3.0', draft: false, prerelease: false }]), true)
  assert.equal(shouldMakeLatest('v0.4.0', [{ tag_name: 'not-a-version', draft: false, prerelease: false }]), true)
  assert.equal(shouldMakeLatest('v0.5.0-rc.1', []), false)
})

test('appends an immutable market record and is idempotent', () => {
  const metadata = { package: { name: 'aiws-next', version: '0.3.0', engines: { dsh: '^0.2.3-alpha.2' } }, tag: 'v0.3.0', commit: 'a'.repeat(40), publishedAt: '2026-12-02T00:00:00.000Z', repository: 'lakii2982/aiws-next' }
  const initial = { format: 1, title: 'AI Workspace NEXT Plugin Market', metadata: {}, plugins: [] }
  const first = updateMarketIndex(initial, metadata)
  assert.equal(first.changed, true)
  assert.deepEqual(first.index.plugins[0].versions[0], { version: '0.3.0', publishTimestamp: 1796169600, source: { type: 'git', url: 'https://github.com/lakii2982/aiws-next', commit: 'a'.repeat(40) }, engines: { dsh: '^0.2.3-alpha.2' } })
  assert.equal(updateMarketIndex(first.index, metadata).changed, false)
  assert.throws(() => updateMarketIndex(first.index, { ...metadata, commit: 'b'.repeat(40) }), /different immutable tag commit/)
})
