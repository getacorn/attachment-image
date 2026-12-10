/**
 * The two routes, spelled once. Both halves import this, so the client cannot ask for a path the node
 * does not answer.
 *
 * Paths are relative to this plugin's own namespace. The host mounts the node half at
 * `/v1/p/agent-attachment-image` and strips that prefix before the handler sees a path; the client's
 * `bridge.api` calls prepend it. That is why the builders below produce a leading-slash path with no
 * origin and no namespace in it.
 */

export const PLUGIN_ID = 'agent-attachment-image'

/** Where the host mounts this plugin's node half.
 *
 * A `bridge.api` call takes the whole node path, not one relative to your own namespace: the bridge
 * matches what you pass against `/v1/p/<yourId>` and refuses anything it cannot place
 * (client-core/host/frames/scopes.ts § allowApi). The node half is the other way round — the host
 * strips this prefix before the handler sees a path — which is why `parseRoute` below reads the bare
 * form and only the two client call sites add this. */
export const NAMESPACE = `/v1/p/${PLUGIN_ID}`

/** A route of ours, as the bridge wants it spelled. */
export const apiPath = (path: string): string => `${NAMESPACE}${path}`

/** Everything the client sends in a URL is opaque text from another plugin's data. Bound it before it
 *  becomes a path segment, and reject rather than sanitise: a "fixed" id addresses the wrong row. */
export const isSafeId = (value: string): boolean => /^[A-Za-z0-9_.:-]{1,128}$/.test(value)

export type DraftAttachmentRef = { taskId: string; attachmentId: string }

export function contentPath(ref: DraftAttachmentRef): string {
  return `/draft-attachments/${encodeURIComponent(ref.attachmentId)}/content?taskId=${encodeURIComponent(ref.taskId)}`
}

export function replacementPath(ref: DraftAttachmentRef): string {
  return `/draft-attachments/${encodeURIComponent(ref.attachmentId)}/replacements?taskId=${encodeURIComponent(ref.taskId)}`
}

export type ParsedRoute =
  | { kind: 'content'; ref: DraftAttachmentRef }
  | { kind: 'replacement'; ref: DraftAttachmentRef }
  | null

/**
 * The inverse, used by the node half. Returns `null` for anything that is not one of the two, which
 * the handler answers with a 404 — the same answer as a well-formed request for something that is not
 * there, so a caller cannot tell a typo from a miss.
 */
export function parseRoute(method: string, url: URL): ParsedRoute {
  const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  if (segments.length !== 3 || segments[0] !== 'draft-attachments') return null
  const attachmentId = segments[1] ?? ''
  const taskId = url.searchParams.get('taskId') ?? ''
  if (!isSafeId(attachmentId) || !isSafeId(taskId)) return null
  const ref = { taskId, attachmentId }
  if (method === 'GET' && segments[2] === 'content') return { kind: 'content', ref }
  if (method === 'POST' && segments[2] === 'replacements') return { kind: 'replacement', ref }
  return null
}
