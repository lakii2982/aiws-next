import assert from 'node:assert/strict'
import test from 'node:test'

import { baselineOf } from './release-preflight.mjs'

const market = {
  plugins: [{
    name: 'aiws-next',
    versions: [{
      version: '0.3.0',
      source: { type: 'git', url: 'https://github.com/lakii2982/aiws-next', commit: 'a'.repeat(40) },
    }],
  }],
}

test('selects the nearest earlier stable release that users can install', () => {
  const releases = [
    { tag_name: 'v0.3.1-rc.1', draft: false, prerelease: true, assets: [{ name: 'aiws-next.tgz' }, { name: 'SHA256SUMS' }] },
    { tag_name: 'v0.3.0', draft: false, prerelease: false, assets: [{ name: 'aiws-next.tgz' }, { name: 'SHA256SUMS' }] },
  ]
  assert.deepEqual(baselineOf('v0.3.1', releases, market), {
    tag: 'v0.3.0', version: '0.3.0', commit: 'a'.repeat(40),
  })
})

test('refuses a release without an immutable market baseline', () => {
  const releases = [{ tag_name: 'v0.3.0', draft: false, prerelease: false, assets: [] }]
  assert.throws(() => baselineOf('v0.3.1', releases, market), /no earlier published stable release/)
})

test('does not use a stable release that is newer than a release candidate', () => {
  const releases = [
    { tag_name: 'v0.3.1', draft: false, prerelease: false, assets: [{ name: 'aiws-next.tgz' }, { name: 'SHA256SUMS' }] },
    { tag_name: 'v0.3.0', draft: false, prerelease: false, assets: [{ name: 'aiws-next.tgz' }, { name: 'SHA256SUMS' }] },
  ]
  assert.equal(baselineOf('v0.3.1-rc.2', releases, market).tag, 'v0.3.0')
})
