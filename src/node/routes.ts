import type { DraftAttachmentsCapability } from 'acorn-plugin-types'
import { parseRoute, type DraftAttachmentRef } from '../shared/routes'
import { isEditorMediaType } from '../shared/wire'

/**
 * The whole node half: two endpoints over `agents.draftAttachments`, and no state.
 *
 * Every rule about what may be stored already lives in the agents store, which this reaches through
 * the capability. What is here is the narrower job of a route: check the method, check the path, bound
 * the ids, bound the body, and turn a refusal into a status. The checks fail fast; they are not a
 * second source of truth, and where they disagree with the store the store wins.
 */

/** Above the agents store's own 10 MiB per attachment and below the bridge's 12 MiB byte cap, so this
 *  refuses only what neither side would have accepted anyway. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024

/** One refusal for every reason a source is not editable — another task's, deleted, already sent,
 *  never there. Saying which would answer questions about attachments on tasks the caller cannot see. */
const NOT_EDITABLE = 'That attachment is not an unsent image on this task.'

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })

const fail = (error: string, status: number, retryable = false): Response =>
  json({ error, retryable }, status)

/** `Content-Disposition` carries a filename, and a filename is a person's content. Quote it and drop
 *  everything that could end the header early or start a second one. */
const dispositionFor = (filename: string): string =>
  `inline; filename="${filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"`

type Capability = () => DraftAttachmentsCapability

/**
 * `resolve` is a getter rather than the capability itself, and is called once per request. Plugin init
 * order is undefined in general, and although `requires.plugins` guarantees agents initialised first, a
 * reload or a disable underneath us would leave a handle captured at init pointing at a dead provider.
 * `ctx.capabilities.require` throws when it is gone, which becomes the retryable 502 below.
 */
export function createAttachmentImageFetch(resolve: Capability) {
  return async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const route = parseRoute(request.method, url)
    if (!route) return fail('No such route.', 404)

    let capability: DraftAttachmentsCapability
    try {
      capability = resolve()
    } catch {
      // The agents plugin is reloading or disabled. Retryable, and deliberately distinct from a
      // refusal about the attachment itself: one is worth trying again and the other never is.
      return fail('The agents plugin is not available on this node right now.', 502, true)
    }

    return route.kind === 'content'
      ? await readContent(capability, route.ref)
      : await createReplacement(capability, route.ref, request)
  }
}

async function readContent(capability: DraftAttachmentsCapability, ref: DraftAttachmentRef): Promise<Response> {
  const found = await capability.read(ref)
  if (!found) return fail(NOT_EDITABLE, 404)
  // The store's media type, not anything the caller said. The editor decodes against this and refuses
  // when it disagrees with what it was told the attachment was.
  if (!isEditorMediaType(found.attachment.mediaType)) return fail(NOT_EDITABLE, 404)
  // A fresh copy of the bytes: `found.bytes` may be a view onto a larger buffer, and handing that
  // straight to `Response` would serve whatever else is in it.
  const body = found.bytes.slice()
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': found.attachment.mediaType,
      'content-length': String(body.byteLength),
      'content-disposition': dispositionFor(found.attachment.filename),
      'cache-control': 'no-store',
    },
  })
}

async function createReplacement(
  capability: DraftAttachmentsCapability,
  ref: DraftAttachmentRef,
  request: Request,
): Promise<Response> {
  const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim() ?? ''
  if (!isEditorMediaType(mediaType)) return fail('A replacement must be a PNG or a JPEG.', 415)

  // Checked before the body is read as well as after, so an oversize upload is refused on its
  // declared length rather than after it has all been buffered. A missing or lying header still gets
  // caught by the second check; this one just makes the common case cheap.
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    return fail('That image is too large to attach.', 413)
  }

  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.byteLength === 0) return fail('A replacement needs bytes.', 400)
  if (bytes.byteLength > MAX_UPLOAD_BYTES) return fail('That image is too large to attach.', 413)

  const filename = filenameFrom(request.headers.get('content-disposition'))
  if (!filename) return fail('A replacement needs a filename.', 400)

  try {
    const attachment = await capability.createReplacement({
      taskId: ref.taskId,
      sourceAttachmentId: ref.attachmentId,
      filename,
      mediaType,
      bytes,
    })
    return json({ attachment }, 201)
  } catch (error) {
    // The store refuses for two families of reason: the source is not editable, or the bytes are not
    // what they claim. Both are the caller's problem and neither is worth retrying, so they share a
    // status. The store's own message is passed through — it names formats and limits, never a path,
    // an attachment's content or another task's rows.
    return fail(messageOf(error) || NOT_EDITABLE, 409)
  }
}

/** The filename `postBytes` put on the request. Basename only: the store normalises names, but a route
 *  that forwards `../` and lets the next layer catch it is one refactor away from being the hole. */
export function filenameFrom(header: string | null): string | null {
  if (!header) return null
  const match = /filename\*?=(?:UTF-8''|)"?([^";]+)"?/i.exec(header)
  const raw = match?.[1]
  if (!raw) return null
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    // A malformed percent-escape is not worth a refusal; the raw text is still a name.
  }
  const base = decoded.split(/[/\\]/).pop()?.trim() ?? ''
  if (!base || base === '.' || base === '..' || base.length > 255) return null
  return base
}

const messageOf = (error: unknown): string =>
  error instanceof Error && error.message.length <= 200 ? error.message : ''
