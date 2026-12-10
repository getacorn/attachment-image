import { defineConfig } from 'vite'
import solid from 'vite-plugin-solid'

// The client half, as one browser file that acorn loads two ways: in a worker for the tree, in an
// iframe for the overlay. A plugin origin serves one script, so there is nothing a second chunk could
// be fetched from — hence `inlineDynamicImports` and no code splitting.
//
// `generate: 'universal'` is what makes the preview's JSX compile into acorn's kit nodes rather than
// into a document. The overlay editor deliberately contains no JSX at all: it is canvas and DOM
// lifecycle, and a second Solid renderer in the same file would buy nothing.
export default defineConfig({
  plugins: [solid({ solid: { generate: 'universal', moduleName: 'acorn-plugin-sdk/remote' } })],
  build: {
    ssr: false,
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: false,
    minify: false,
    reportCompressedSize: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: 'src/client/index.ts',
      output: { format: 'es', entryFileNames: 'client.js', codeSplitting: false },
    },
  },
})
