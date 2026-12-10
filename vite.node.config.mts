import { builtinModules } from 'node:module'
import { defineConfig } from 'vite'

// The node half, as one ESM file.
//
// Everything is inlined except Node's own builtins. An installed plugin is a bare directory under the
// node's data root with no `node_modules` beside it, so a bare specifier that survives the build
// resolves on the machine that wrote it and fails on every machine that installs it. `ssr.noExternal`
// is the switch: an SSR build externalises dependencies by default, which is backwards here.
export default defineConfig({
  ssr: { noExternal: true, target: 'node' },
  build: {
    ssr: true,
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: false,
    minify: false,
    reportCompressedSize: false,
    rollupOptions: {
      input: 'src/node/index.ts',
      external: (id) => builtinModules.includes(id.replace(/^node:/, '')),
      output: { format: 'es', entryFileNames: 'node.js' },
    },
  },
})
