import { describe, expect, it } from 'vitest'
import { apiPath, contentPath, isSafeId, parseRoute, replacementPath, NAMESPACE } from './routes'

const ref = { taskId: 't1', attachmentId: 'a1' }

// The two halves spell a path differently and the difference is not symmetrical, which is the trap
// this file exists for. `bridge.api` matches the whole node path against `/v1/p/<pluginId>` and refuses
// anything else with "route is not on the plugin bridge table"; the node half has that prefix stripped
// before the handler runs. So the client sends `apiPath(...)` and the node parses the bare form.

describe('what the client sends', () => {
  it('addresses this plugin’s own namespace, which is the only one the bridge allows', () => {
    for (const path of [apiPath(contentPath(ref)), apiPath(replacementPath(ref))]) {
      expect(path.startsWith(`${NAMESPACE}/`)).toBe(true)
      expect(NAMESPACE).toBe('/v1/p/agent-attachment-image')
    }
  })

  it('carries the task as a query and the attachment in the path', () => {
    expect(apiPath(contentPath(ref))).toBe('/v1/p/agent-attachment-image/draft-attachments/a1/content?taskId=t1')
    expect(apiPath(replacementPath(ref))).toBe('/v1/p/agent-attachment-image/draft-attachments/a1/replacements?taskId=t1')
  })

  it('escapes an id rather than letting it shape the path', () => {
    const nasty = { taskId: 'a/b', attachmentId: '../x' }
    expect(apiPath(contentPath(nasty))).not.toContain('../')
    expect(apiPath(contentPath(nasty))).not.toContain('a/b')
  })
})

describe('what the node parses', () => {
  it('reads the bare form, because the host strips the namespace first', () => {
    expect(parseRoute('GET', new URL(`https://n${contentPath(ref)}`))).toEqual({ kind: 'content', ref })
    expect(parseRoute('POST', new URL(`https://n${replacementPath(ref)}`))).toEqual({ kind: 'replacement', ref })
  })

  it('does not answer a path that still carries the namespace', () => {
    expect(parseRoute('GET', new URL(`https://n${apiPath(contentPath(ref))}`))).toBeNull()
  })
})

describe('isSafeId', () => {
  it('takes an ordinary id and refuses a separator, a space or an empty one', () => {
    expect(isSafeId('att-1')).toBe(true)
    expect(isSafeId('a/b')).toBe(false)
    expect(isSafeId('a b')).toBe(false)
    expect(isSafeId('')).toBe(false)
    expect(isSafeId('x'.repeat(129))).toBe(false)
    // `..` passes, and is meant to: an id is a database key here, never a path segment on disk. What
    // has to be refused is a separator, which is the only character that could make it one.
    expect(isSafeId('..')).toBe(true)
  })
})
