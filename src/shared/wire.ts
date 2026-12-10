/**
 * What the preview hands the overlay, and what the overlay hands back. JSON, under 64 KiB, and
 * checked on arrival at both ends.
 *
 * The two runtimes are two realms in one bundle, and the boundary between them is as untrusted as any
 * other: the input arrives through the host as `unknown`, and the result arrives through a promise the
 * preview did not build. Hand-written guards rather than a schema library, because there are two
 * shapes and a dependency here would outweigh them.
 *
 * No image bytes, no operation history and no annotation text ever appear in either. Bytes go over a
 * route; annotation text is a person's content and has no business in a message the host relays.
 */

/** The overlay frame's id, spelled the same in the manifest and in the call that opens it.
 *
 * Prefixed with the plugin's own id deliberately. The host rewrites any contribution id that sits
 * outside the plugin's namespace (client-core/host/plugins/contributionIds.ts), and it rewrites the
 * manifest's reference to it as well — but not the string a running tree passes to `openOverlay`. A
 * bare `editor` would therefore be compared against `agent-attachment-image.editor` and refused. Naming
 * it inside the namespace means no rewrite happens and both sides read the same thing. */
export const EDITOR_OVERLAY_ID = 'agent-attachment-image.editor'

export const EDITABLE_MEDIA_TYPES = ['image/png', 'image/jpeg'] as const

export type EditorMediaType = (typeof EDITABLE_MEDIA_TYPES)[number]

export const isEditorMediaType = (value: unknown): value is EditorMediaType =>
  typeof value === 'string' && (EDITABLE_MEDIA_TYPES as readonly string[]).includes(value)

export type EditorInput = {
  taskId: string
  attachmentId: string
  filename: string
  mediaType: EditorMediaType
  byteSize: number
}

export type EditorResult =
  | { kind: 'applied'; expectedAttachmentId: string; replacementAttachmentId: string }
  /** The store deduplicated the export back to the source, so there is nothing to swap. */
  | { kind: 'unchanged' }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const nonEmpty = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

/** Fields this does not read are ignored rather than refused, so a later version of the opener can add
 *  one without breaking an older overlay. */
export function parseEditorInput(value: unknown): EditorInput | null {
  if (!isRecord(value)) return null
  const { taskId, attachmentId, filename, mediaType, byteSize } = value
  if (!nonEmpty(taskId, 128) || !nonEmpty(attachmentId, 128)) return null
  if (!nonEmpty(filename, 255)) return null
  if (!isEditorMediaType(mediaType)) return null
  if (typeof byteSize !== 'number' || !Number.isFinite(byteSize) || byteSize < 0) return null
  return { taskId, attachmentId, filename, mediaType, byteSize }
}

export function parseEditorResult(value: unknown): EditorResult | null {
  if (!isRecord(value)) return null
  if (value.kind === 'unchanged') return { kind: 'unchanged' }
  if (value.kind !== 'applied') return null
  const { expectedAttachmentId, replacementAttachmentId } = value
  if (!nonEmpty(expectedAttachmentId, 128) || !nonEmpty(replacementAttachmentId, 128)) return null
  // A result that says it replaced an attachment with itself is a bug wherever it came from, and the
  // composer would refuse the swap anyway. Reading it as `unchanged` is both true and quieter.
  if (expectedAttachmentId === replacementAttachmentId) return null
  return { kind: 'applied', expectedAttachmentId, replacementAttachmentId }
}

/** What the replacement route answers with, as the overlay reads it back. The node put it there, but
 *  it crossed the host to get here, so it is parsed like anything else. */
export type ReplacementAnswer = { id: string; taskId: string; filename: string; mediaType: string; byteSize: number }

/**
 * The JSON a byte call answered with.
 *
 * `postBytes` is declared `Promise<T>`, but every `api.bytes` call resolves with the same
 * `{ bytes, type, filename }` shape a `getBytes` does — the broker posts bytes both ways and the SDK
 * casts them (client-core/host/frames/{broker,sdk}.ts). So a route that answers JSON hands back its
 * bytes, and reading `T` straight off gives an object with no fields you asked for.
 *
 * Written to take either, so this keeps working if the host ever decodes for us: a byte response is
 * unwrapped, anything else is already the answer.
 */
export function readJsonAnswer(value: unknown): unknown {
  if (!isRecord(value)) return value
  const { bytes } = value
  if (!(bytes instanceof Uint8Array)) return value
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

export function parseReplacementAnswer(value: unknown): ReplacementAnswer | null {
  if (!isRecord(value)) return null
  const attachment = value.attachment
  if (!isRecord(attachment)) return null
  const { id, taskId, filename, mediaType, byteSize } = attachment
  if (!nonEmpty(id, 128) || !nonEmpty(taskId, 128) || !nonEmpty(filename, 255)) return null
  if (!nonEmpty(mediaType, 128)) return null
  if (typeof byteSize !== 'number' || !Number.isFinite(byteSize) || byteSize < 0) return null
  return { id, taskId, filename, mediaType, byteSize }
}
