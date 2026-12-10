// One bundle, two runtimes: prove the branch in `src/client/index.ts` before installing anything.
//
// Nothing in acorn proves this. The loaded plugins it ships are trees only, so a bundle that serves a
// worker and an iframe from one file is unproven ground, and the failure mode is quiet — the worker
// crashes on a `document` reference at import time and the slot draws a placeholder.
//
// So: import the built file twice, once with no `document` and once with a stub, and check it reached
// the right mount each time. Deliberately not a vitest file. What is under test is the built artefact,
// and a test that transformed the sources instead would be testing something the host never loads.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const run = (label, setup, expected) => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `${setup}
    try { await import('./dist/client.js') } catch (error) { console.log('THREW:' + error.message) }
    console.log('REACHED:' + (globalThis.__reached ?? 'nothing'))`], { encoding: 'utf8' })
  const reached = /REACHED:(\w+)/.exec(result.stdout)?.[1]
  const ok = reached === expected
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: reached ${reached}, wanted ${expected}`)
  return ok
}

// A worker: no document, and the tree port arrives over `postMessage`. `mountTree` registers a message
// listener and returns, so reaching it without throwing is the whole assertion.
const worker = `
  globalThis.self = globalThis
  globalThis.postMessage = () => {}
  globalThis.addEventListener = (type) => { if (type === 'message') globalThis.__reached = 'tree' }
`

// A frame: a document exists. The stub is the smallest one `mountFrame` gets through — it makes a
// style element, a root div, and hangs four tooltip listeners — and then stalls on acorn's handshake,
// which never arrives here. That is fine: what this asks is which branch was taken.
const frame = `
  const element = () => ({ style: {}, dataset: {}, append() {}, setAttribute() {}, addEventListener() {} })
  globalThis.window = { parent: { postMessage() {} }, addEventListener() {}, location: { href: 'about:blank' } }
  globalThis.addEventListener = () => {}
  globalThis.document = {
    createElement: () => { globalThis.__reached = 'frame'; return element() },
    head: element(), body: element(), addEventListener() {}, defaultView: null,
  }
`

// `dist` is the folder Acorn installs, so everything the manifest names has to be beside the manifest
// inside it. Picking the repository root instead gets you a plugin directory carrying `node_modules`;
// picking a `dist` with no manifest in it gets you 'acorn-plugin.json is missing or does not match the
// plugin manifest schema', which does not tell you which of the two it was.
const distIsInstallable = () => {
  const manifestPath = join('dist', 'acorn-plugin.json')
  if (!existsSync(manifestPath)) {
    console.log('FAIL dist: no acorn-plugin.json. Run `pnpm build`.')
    return false
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const missing = [manifest.node, manifest.client].filter((path) => path && !existsSync(join('dist', path)))
  if (missing.length) {
    console.log(`FAIL dist: the manifest names ${missing.join(' and ')}, which dist does not contain.`)
    return false
  }
  console.log('ok   dist: acorn-plugin.json, and everything it names, are in the folder you install')
  return true
}

const passed = [run('worker branch', worker, 'tree'), run('frame branch', frame, 'frame'), distIsInstallable()]
if (!passed.every(Boolean)) process.exit(1)
