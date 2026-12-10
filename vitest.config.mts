import { defineConfig } from 'vitest/config'
import solid from 'vite-plugin-solid'

// Bare Node. The edit model, the wire guards and the node routes are plain functions over plain data,
// and the preview is a tree rather than a document: what it produces is a graph of nodes, which is
// inspectable without a DOM.
//
// The same universal Solid transform the client build uses, so the preview test exercises what ships
// rather than a second compilation of it.
//
// The canvas editor has no test here. A stub canvas records that a call happened, not what it drew, so
// a test against one would assert the code ran. The README's manual pass covers it instead.
export default defineConfig({
  plugins: [solid({ solid: { generate: 'universal', moduleName: 'acorn-plugin-sdk/remote' } })],
  resolve: { conditions: ['browser'] },
  test: { environment: 'node' },
})
