import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

const stylesheet = fileURLToPath(new URL('./src/office-client/office.css', import.meta.url))

export default defineConfig([
  {
    entry: { index: 'src/office/plugin.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false,
    platform: 'node', target: 'es2024', dts: true, clean: true,
    deps: { neverBundle: [/^@deepseek-ai\//, 'proper-lockfile', 'zod'] },
  },
  {
    entry: { client: 'src/office-client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser',
    clean: false, dts: false,
    plugins: [{ name: 'watch-office-styles', buildStart() { this.addWatchFile(stylesheet) } }],
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: {
      entryFileNames: 'client.js',
      banner() {
        const css = JSON.stringify(readFileSync(stylesheet, 'utf8'))
        return `window.__ModuleLoader__.load({ id: "aiws-next", meta: () => ({ stylesheets: { "office.css": { text: () => ${css} } } }), factory: (require) => {`
      },
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
])
