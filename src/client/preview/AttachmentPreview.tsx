import { createSignal, Show } from 'solid-js'
import type { AcornBridge, TreeMount } from 'acorn-plugin-sdk'
import { Button, Chip, Icon, Inline } from 'acorn-plugin-sdk/remote'
import { EDITOR_OVERLAY_ID, isEditorMediaType, parseEditorResult, type EditorInput } from '../../shared/wire'

/**
 * The compact preview the agent composer draws instead of its own chip, and the thing that hands the
 * result back to it.
 *
 * A tree rather than an iframe, so it inherits the shell's focus, keyboard handling, ARIA and style
 * pack. It never sees a byte: the image lives behind a route the overlay fetches, and everything that
 * crosses here is metadata and two ids.
 *
 * A metadata chip, not a thumbnail. That is what the composer draws for every other attachment, and a
 * row where one attachment is a picture and the rest are chips reads as a bug.
 *
 * Two things here are not what writing this against the in-process kit would suggest. Every prop
 * crosses a port as JSON, so the glyph is a child of the chip rather than its `leading` prop: an
 * element in a prop is dropped on arrival. And `gap` takes a space role, not a size — `xs` is a size
 * and would be dropped the same way. `preview.test.tsx` is the check for both.
 */

type Attachment = { id: string; filename: string; mediaType: string; byteSize: number }

type PreviewProps = {
  attachment: Attachment
  taskId: string
  sessionId: string
  host: TreeMount['host']
  bridge: AcornBridge
}

const kib = (bytes: number): number => Math.max(1, Math.round(bytes / 1024))

/** One string, not three expressions with a number among them. A text node's value has to be a string
 *  by the time it reaches the host: `sanitizeProps` replaces anything else with `''`, so interpolating
 *  the size directly renders the label as "image.png ·  KiB" and reports nothing. */
const label = (attachment: Attachment): string =>
  `${attachment.filename} · ${kib(attachment.byteSize)} KiB`

export function AttachmentPreview(props: PreviewProps) {
  const [busy, setBusy] = createSignal(false)
  // A terminal draws trees and has no iframe, so `openOverlay` rejects there for good. Once that has
  // happened, the Edit control is a button that can never work, and a control that cannot work is
  // worse than no control.
  const [editable, setEditable] = createSignal(true)

  async function edit(): Promise<void> {
    if (busy()) return
    // Captured now, deliberately. The composer can replace what is in this slot while the editor is
    // open, and a result that came back for a different attachment must not be committed.
    const attachment = props.attachment
    if (!isEditorMediaType(attachment.mediaType)) return
    const input: EditorInput = {
      taskId: props.taskId,
      attachmentId: attachment.id,
      filename: attachment.filename,
      mediaType: attachment.mediaType,
      byteSize: attachment.byteSize,
    }
    setBusy(true)
    try {
      const result = parseEditorResult(await props.host.openOverlay(EDITOR_OVERLAY_ID, input))
      // `null` is every dismissal — Escape, the backdrop, the close control, this slot unmounting — and
      // a malformed result is one too. Neither is a failure to report.
      if (!result || result.kind === 'unchanged') return
      if (result.expectedAttachmentId !== attachment.id) return
      // Wait for the composer's answer rather than redrawing against an attachment that may not be in
      // the turn. The compare-and-swap is the owner's, and this is a request it is free to refuse.
      await props.host.invoke('replace', {
        expectedAttachmentId: result.expectedAttachmentId,
        replacementAttachmentId: result.replacementAttachmentId,
      })
    } catch (cause) {
      if (isUnsupportedHost(cause)) {
        setEditable(false)
        return
      }
      // A toast, not a line in the composer. This row is one line of chips beside the send button, and
      // a failure drawn into it reflows the composer and then stays there until the next edit — long
      // after the reader has moved on. The transient stack is where the shell puts everything else of
      // this shape.
      void props.bridge.ui.toast('That image could not be replaced.', composerSaid(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Inline gap="inline" wrap>
      <Chip title={props.attachment.filename}>
        <Icon name="image" />
        {label(props.attachment)}
      </Chip>
      <Show when={editable()}>
        <Button
          variant="bare"
          size="xs"
          disabled={busy()}
          busy={busy()}
          label={`Edit ${props.attachment.filename}`}
          onPress={() => void edit()}
        >
          Edit
        </Button>
      </Show>
    </Inline>
  )
}

const isUnsupportedHost = (cause: unknown): boolean =>
  typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'unsupported_host'

/**
 * The composer's own reason for refusing, when it gave one.
 *
 * Its refusals are sentences meant for a reader — "That attachment is no longer in this draft." — and
 * the tree channel hands them back under `internal`, because they arrive as a thrown error from the
 * owner rather than as a decision the transport made. Every other code is the machinery talking: a
 * deadline, an unmounted slot, a size cap. "the owner did not answer in time" is true and tells a
 * reader nothing, so the title stands alone.
 *
 * Never the filename and never anything typed into the editor. This outlives the overlay it came from.
 */
const composerSaid = (cause: unknown): string | undefined => {
  if (!(cause instanceof Error) || (cause as { code?: unknown }).code !== 'internal') return undefined
  return cause.message && cause.message.length <= 160 ? cause.message : undefined
}
