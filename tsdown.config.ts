import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'

const inlineCss = {
  name: 'inline-css',
  resolveId(source: string, importer?: string) {
    if (source.endsWith('.css?raw') && importer) return resolve(dirname(importer), source)
  },
  load(id: string) {
    if (id.endsWith('.css?raw')) return { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
  },
}

export default defineConfig([
  {
    entry: { index: 'src/office/plugin.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false,
    platform: 'node', target: 'es2024', dts: true, clean: true,
    deps: { neverBundle: [/^@deepseek-ai\//, 'proper-lockfile', 'zod'] },
  },
  {
    entry: { client: 'src/office-client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser',
    clean: false, dts: false, plugins: [inlineCss],
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: {
      entryFileNames: 'client.js',
      banner: 'window.__ModuleLoader__.load({ id: "aiws-next", factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
])
