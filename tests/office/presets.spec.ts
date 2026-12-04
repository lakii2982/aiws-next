import { resolve } from 'node:path'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { expect, it } from 'vitest'
import { controllerPreset, workerPreset } from '../../src/office/native.ts'

it('mounts business tools only on the execution preset and keeps user decisions on the controller', () => {
  const [patch] = loadOverlayPatches('aiws-next', resolve('cordis.patch.yml'))
  const entries = patch!.insert as { name: string; config?: { id: string; plugins: { name: string; config?: unknown }[] } }[]
  for (const id of [controllerPreset, workerPreset]) {
    const plugins = entries.find(entry => entry.config?.id === id)!.config!.plugins
    const names = plugins.map(plugin => plugin.name)
    for (const name of ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'tool-jobs', 'skill-filesystem', 'tool-skill', 'tool-web', 'tool-office']) {
      expect(names.includes('@deepseek-ai/dsh-' + name)).toBe(id === workerPreset)
    }
    if (id === workerPreset) expect(plugins.find(plugin => plugin.name.endsWith('tool-fs-search'))?.config)
      .toMatchObject({ sampleOverCapGlobResults: expect.any(Boolean) })
    expect(names.includes('@deepseek-ai/dsh-tool-ask-user')).toBe(id === controllerPreset)
    expect(names).not.toContain('aiws-next')
    expect(names).not.toContain('@deepseek-ai/dsh-tool-executor-native')
  }
})
