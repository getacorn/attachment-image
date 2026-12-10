import type { AcornBridge } from 'acorn-plugin-sdk'
import { apiPath, contentPath, replacementPath } from '../../shared/routes'
import {
  parseEditorInput,
  parseReplacementAnswer,
  readJsonAnswer,
  type EditorInput,
  type EditorResult,
} from '../../shared/wire'
import {
  annotatedFilename,
  appendStrokePoint,
  buildText,
  canRedo,
  canUndo,
  commit,
  emptyHistory,
  EDITOR_COLORS,
  exportQuality,
  finishStroke,
  penWidths,
  rasterize,
  redo,
  refuseSource,
  textSizes,
  toClientPoint,
  toImagePoint,
  undo,
  type EditOperation,
  type EditorColor,
  type EditorHistory,
  type ImagePoint,
  type PenSize,
  type StrokeOperation,
} from './model'

/**
 * The overlay editor: DOM, canvas and pointer lifecycle over the pure model next door.
 *
 * Deliberately no Solid. The tree half already pulls Solid's universal renderer into this one bundle,
 * and a second renderer beside it would put two Solid instances in one file to save a few `textContent`
 * assignments. What is here instead is one `paint()` that redraws the canvas and one `sync()` that
 * pushes state onto the controls, both called after anything changes.
 */

const TOOLS = ['pen', 'text'] as const
type Tool = (typeof TOOLS)[number]

const SIZES: PenSize[] = ['small', 'medium', 'large']
const SIZE_LABELS: Record<PenSize, string> = { small: 'Small', medium: 'Medium', large: 'Large' }
const COLOR_NAMES = Object.keys(EDITOR_COLORS) as EditorColor[]

/** Remembered across overlays under this plugin's own namespaced state. The image and the history are
 *  never persisted: they are a person's content, and recovering an unfinished edit would put it in a
 *  second, less governed store. */
const PREFS_KEY = 'editor-prefs'
type Prefs = { tool: Tool; color: EditorColor; size: PenSize }
const DEFAULT_PREFS: Prefs = { tool: 'pen', color: 'red', size: 'medium' }

const parsePrefs = (value: unknown): Prefs => {
  const record = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  return {
    tool: TOOLS.includes(record.tool as Tool) ? (record.tool as Tool) : DEFAULT_PREFS.tool,
    color: COLOR_NAMES.includes(record.color as EditorColor) ? (record.color as EditorColor) : DEFAULT_PREFS.color,
    size: SIZES.includes(record.size as PenSize) ? (record.size as PenSize) : DEFAULT_PREFS.size,
  }
}

type ApplyState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'encoding' }
  | { kind: 'uploading' }
  | { kind: 'failed'; message: string }

export function mountImageEditor(bridge: AcornBridge, root: HTMLElement): void {
  // A frame is created per surface, so this branch is a bug in the manifest rather than a race. Say so
  // and draw nothing: an editor with no attachment to edit has nothing safe to do.
  if (bridge.context.target !== 'overlay') {
    root.textContent = 'This editor only runs as an overlay.'
    return
  }
  const input = parseEditorInput(bridge.context.input)
  if (!input) {
    root.textContent = 'This editor was opened without an attachment to edit.'
    return
  }
  new ImageEditor(bridge, root, input).start()
}

class ImageEditor {
  private history: EditorHistory = emptyHistory()
  private prefs: Prefs = DEFAULT_PREFS
  private state: ApplyState = { kind: 'loading' }
  private bitmap: ImageBitmap | null = null
  private size = { width: 0, height: 0 }
  private stroke: readonly ImagePoint[] = []
  private strokePointer: number | null = null
  private frame = 0
  private closing = false
  private readonly abort = new AbortController()
  private readonly ui: Ui

  constructor(
    private readonly bridge: AcornBridge,
    root: HTMLElement,
    private readonly input: EditorInput,
  ) {
    this.ui = buildUi(root, input)
    this.wire()
  }

  start(): void {
    void this.bridge.state.get(PREFS_KEY).then((value) => {
      this.prefs = parsePrefs(value)
      this.sync()
    })
    void this.load()
  }

  // ── Loading ─────────────────────────────────────────────────────────────────────────────────────

  private async load(): Promise<void> {
    this.setState({ kind: 'loading' })
    try {
      const response = await this.bridge.api.getBytes(
        apiPath(contentPath({ taskId: this.input.taskId, attachmentId: this.input.attachmentId })),
        { signal: this.abort.signal },
      )
      // The route's media type is the store's answer and the opener's is a claim. Disagreement means
      // the attachment is not the one the preview thought it was, and decoding on either would be
      // guessing at somebody's file.
      if (response.type !== this.input.mediaType) {
        throw new Error('That attachment is not the image this editor was opened for.')
      }
      const bitmap = await createImageBitmap(new Blob([response.bytes.slice()], { type: response.type }))
      if (this.abort.signal.aborted) {
        bitmap.close()
        return
      }
      // Before the working canvas is allocated, because the allocation is what hurts. `createImageBitmap`
      // has already baked JPEG orientation into these dimensions, so they are canonical and the export
      // inherits them.
      const refusal = refuseSource(bitmap.width, bitmap.height)
      if (refusal) {
        bitmap.close()
        throw new Error(
          refusal === 'empty'
            ? 'That image has no pixels to edit.'
            : 'That image is too large to edit here.',
        )
      }
      this.bitmap = bitmap
      this.size = { width: bitmap.width, height: bitmap.height }
      this.ui.canvas.width = bitmap.width
      this.ui.canvas.height = bitmap.height
      this.ui.meta.textContent = `${this.input.mediaType === 'image/png' ? 'PNG' : 'JPEG'} · ${bitmap.width} × ${bitmap.height}`
      this.setState({ kind: 'idle' })
      this.paint()
    } catch (error) {
      if (this.abort.signal.aborted) return
      this.setState({ kind: 'failed', message: messageOf(error, 'That image could not be loaded.') })
    }
  }

  // ── Painting ────────────────────────────────────────────────────────────────────────────────────

  /** Committed operations plus the stroke in flight. The in-flight one is drawn but not committed, so
   *  a pointer cancel discards it without touching history. */
  private operations(): EditOperation[] {
    const live = finishStroke(this.stroke, this.prefs.color, this.penWidth())
    return live ? [...this.history.committed, live] : [...this.history.committed]
  }

  private paint(): void {
    const context = this.ui.canvas.getContext('2d')
    if (!context || !this.bitmap) return
    rasterize(context, this.bitmap, this.size, this.operations())
  }

  /** Coalesce to one repaint a frame. A trackpad emits pointer moves far faster than the display can
   *  show them, and replaying the whole history per sample is what makes a long edit crawl. */
  private schedulePaint(): void {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.paint()
    })
  }

  private penWidth(): number {
    return penWidths(this.size.width, this.size.height)[this.prefs.size]
  }

  private textSize(): number {
    return textSizes(this.size.width, this.size.height)[this.prefs.size]
  }

  // ── Controls ────────────────────────────────────────────────────────────────────────────────────

  private wire(): void {
    const { ui } = this
    for (const tool of TOOLS) {
      ui.tools[tool].addEventListener('click', () => this.setPrefs({ tool }))
    }
    for (const color of COLOR_NAMES) {
      ui.colors[color].addEventListener('click', () => this.setPrefs({ color }))
    }
    for (const size of SIZES) {
      ui.sizes[size].addEventListener('click', () => this.setPrefs({ size }))
    }
    ui.undo.addEventListener('click', () => this.undo())
    ui.redo.addEventListener('click', () => this.redo())
    ui.reset.addEventListener('click', () => this.reset())
    ui.cancel.addEventListener('click', () => void this.close(undefined))
    ui.apply.addEventListener('click', () => void this.apply())
    ui.retry.addEventListener('click', () => void this.load())

    ui.canvas.addEventListener('pointerdown', (event) => this.onPointerDown(event))
    ui.canvas.addEventListener('pointermove', (event) => this.onPointerMove(event))
    ui.canvas.addEventListener('pointerup', (event) => this.onPointerUp(event))
    ui.canvas.addEventListener('pointercancel', () => this.cancelStroke())

    ui.textEntry.addEventListener('keydown', (event) => this.onTextKey(event))
    ui.textEntry.addEventListener('input', () => this.sizeTextEntry())

    window.addEventListener('keydown', (event) => this.onKeyDown(event))
    // Every exit path runs through here: the host's close control, a dismissal, and navigation all end
    // this document. Leaving a bitmap or a capture behind would outlive the frame that owned it.
    window.addEventListener('pagehide', () => this.dispose(), { once: true })
  }

  private setPrefs(patch: Partial<Prefs>): void {
    // Switching tool mid-entry keeps what was typed rather than throwing it away: the reader reached
    // for a different control, not for Cancel.
    if (patch.tool && patch.tool !== this.prefs.tool) this.commitTextEntry()
    this.prefs = { ...this.prefs, ...patch }
    void this.bridge.state.set(PREFS_KEY, this.prefs)
    this.sync()
    this.sizeTextEntry()
  }

  private setState(state: ApplyState): void {
    this.state = state
    this.sync()
  }

  private busy(): boolean {
    return this.state.kind === 'loading' || this.state.kind === 'encoding' || this.state.kind === 'uploading' || this.closing
  }

  /** One place that pushes state onto the controls, called after anything changes. A handful of
   *  `disabled` and `aria-pressed` assignments is cheaper than a framework and easier to read than
   *  several handlers each poking at their own button. */
  private sync(): void {
    const { ui } = this
    const busy = this.busy()
    const loaded = this.bitmap !== null
    for (const tool of TOOLS) ui.tools[tool].setAttribute('aria-pressed', String(this.prefs.tool === tool))
    for (const color of COLOR_NAMES) ui.colors[color].setAttribute('aria-pressed', String(this.prefs.color === color))
    for (const size of SIZES) ui.sizes[size].setAttribute('aria-pressed', String(this.prefs.size === size))
    for (const button of [...Object.values(ui.tools), ...Object.values(ui.colors), ...Object.values(ui.sizes)]) {
      button.disabled = busy || !loaded
    }
    ui.undo.disabled = busy || !canUndo(this.history)
    ui.redo.disabled = busy || !canRedo(this.history)
    ui.reset.disabled = busy || !canUndo(this.history)
    ui.apply.disabled = busy || !loaded
    ui.cancel.disabled = this.closing
    ui.canvas.classList.toggle('text-tool', this.prefs.tool === 'text')
    ui.canvas.hidden = !loaded
    ui.retry.hidden = this.state.kind !== 'failed' || loaded

    ui.status.dataset.tone = this.state.kind === 'failed' ? 'error' : 'info'
    ui.status.textContent =
      this.state.kind === 'loading' ? 'Loading the image…'
      : this.state.kind === 'encoding' ? 'Preparing the image…'
      : this.state.kind === 'uploading' ? 'Saving the image…'
      : this.state.kind === 'failed' ? this.state.message
      : ''
  }

  // ── Pen ─────────────────────────────────────────────────────────────────────────────────────────

  private pointOf(event: PointerEvent): ImagePoint {
    return toImagePoint(
      { x: event.clientX, y: event.clientY },
      this.ui.canvas.getBoundingClientRect(),
      this.size,
    )
  }

  private onPointerDown(event: PointerEvent): void {
    if (this.busy() || !this.bitmap) return
    if (this.prefs.tool === 'text') {
      this.openTextEntry(this.pointOf(event))
      return
    }
    // One active pointer. A second finger during a stroke is a scroll gesture the browser already
    // swallowed, not a second line somebody meant to draw.
    if (this.strokePointer !== null) return
    event.preventDefault()
    this.strokePointer = event.pointerId
    // Capture, so a stroke that leaves the canvas keeps arriving here. `toImagePoint` clamps those
    // samples to the edge, which is what a pointer running off the image should draw.
    this.ui.canvas.setPointerCapture(event.pointerId)
    this.stroke = [this.pointOf(event)]
    this.schedulePaint()
  }

  private onPointerMove(event: PointerEvent): void {
    if (event.pointerId !== this.strokePointer) return
    // Pressure is ignored on purpose: a stylus and a trackpad must export the same line, and a width
    // that varies with how hard somebody pressed is not something they can see before they commit.
    const next = appendStrokePoint(this.stroke, this.pointOf(event), this.penWidth())
    if (next === this.stroke) return
    this.stroke = next
    this.schedulePaint()
  }

  private onPointerUp(event: PointerEvent): void {
    if (event.pointerId !== this.strokePointer) return
    const operation = finishStroke(this.stroke, this.prefs.color, this.penWidth())
    this.releasePointer()
    this.stroke = []
    if (operation) this.commitOperation(operation)
    else this.schedulePaint()
  }

  private cancelStroke(): void {
    this.releasePointer()
    this.stroke = []
    this.schedulePaint()
  }

  private releasePointer(): void {
    if (this.strokePointer === null) return
    if (this.ui.canvas.hasPointerCapture(this.strokePointer)) {
      this.ui.canvas.releasePointerCapture(this.strokePointer)
    }
    this.strokePointer = null
  }

  // ── Text ────────────────────────────────────────────────────────────────────────────────────────

  private textAt: ImagePoint | null = null

  private openTextEntry(at: ImagePoint): void {
    this.commitTextEntry()
    this.textAt = at
    const { textEntry } = this.ui
    textEntry.value = ''
    textEntry.hidden = false
    this.sizeTextEntry()
    textEntry.focus()
  }

  /** Park the box where the click landed and scale its type to the display, so what is typed is about
   *  the size it will be drawn. The inverse of the mapping the pen uses, against the same rectangle. */
  private sizeTextEntry(): void {
    if (!this.textAt) return
    const { canvas, textEntry, stage } = this.ui
    const canvasRect = canvas.getBoundingClientRect()
    const stageRect = stage.getBoundingClientRect()
    const at = toClientPoint(this.textAt, canvasRect, this.size)
    const scale = this.size.width > 0 ? canvasRect.width / this.size.width : 1
    textEntry.style.left = `${at.x - stageRect.left}px`
    textEntry.style.top = `${at.y - stageRect.top}px`
    textEntry.style.fontSize = `${Math.max(8, this.textSize() * scale)}px`
    textEntry.style.color = EDITOR_COLORS[this.prefs.color]
    textEntry.style.height = 'auto'
    textEntry.style.height = `${textEntry.scrollHeight}px`
  }

  private onTextKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      // Before the host sees it. Escape means "abandon this caption", and only once there is no caption
      // does it mean "abandon the edit".
      event.preventDefault()
      event.stopPropagation()
      this.discardTextEntry()
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      this.commitTextEntry()
    }
  }

  private commitTextEntry(): void {
    const at = this.textAt
    if (!at) return
    const text = this.ui.textEntry.value
    this.discardTextEntry()
    const result = buildText({ text, color: this.prefs.color, size: this.textSize(), at })
    if (!result.ok) {
      // Empty is the ordinary way to change your mind about a caption, so it is silent. Too long is a
      // refusal the reader has to hear, because the alternative is an export missing what they typed.
      if (result.reason === 'too-long') this.setState({ kind: 'failed', message: 'That caption is too long to add.' })
      return
    }
    this.commitOperation(result.operation)
  }

  private discardTextEntry(): void {
    this.textAt = null
    this.ui.textEntry.hidden = true
    this.ui.textEntry.value = ''
    this.ui.canvas.focus()
  }

  // ── History ─────────────────────────────────────────────────────────────────────────────────────

  private commitOperation(operation: EditOperation | StrokeOperation): void {
    const result = commit(this.history, operation)
    if (!result.ok) {
      this.setState({ kind: 'failed', message: 'This image already has as many marks as the editor holds.' })
      this.paint()
      return
    }
    this.history = result.history
    if (this.state.kind === 'failed') this.state = { kind: 'idle' }
    this.sync()
    this.paint()
  }

  private undo(): void {
    this.history = undo(this.history)
    this.sync()
    this.paint()
  }

  private redo(): void {
    this.history = redo(this.history)
    this.sync()
    this.paint()
  }

  private reset(): void {
    // One mark is what Undo is for, and a confirm for it is a dialog in front of a mistake somebody
    // has already noticed. More than one is worth asking about, because Reset throws away work Undo
    // would take a while to walk back.
    if (this.history.committed.length > 1 && !window.confirm('Remove every mark from this image?')) return
    this.history = emptyHistory()
    this.sync()
    this.paint()
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (this.busy()) return
    // The caption box is a text field; its own undo belongs to it.
    if (!this.ui.textEntry.hidden && event.target === this.ui.textEntry) return
    const accel = event.metaKey || event.ctrlKey
    if (!accel) return
    const key = event.key.toLowerCase()
    if (key === 'z' && !event.shiftKey) {
      event.preventDefault()
      this.undo()
    } else if ((key === 'z' && event.shiftKey) || key === 'y') {
      event.preventDefault()
      this.redo()
    } else if (key === 'enter') {
      event.preventDefault()
      void this.apply()
    }
  }

  // ── Apply ───────────────────────────────────────────────────────────────────────────────────────

  private async apply(): Promise<void> {
    if (this.busy() || !this.bitmap) return
    // Whatever is half-typed is part of what the reader is applying. Committing it is what they would
    // expect from pressing Apply with a caption on screen.
    this.commitTextEntry()
    // Nothing committed is not an edit. Closing without a result is the same thing as Cancel, and it
    // creates no candidate attachment for the store to collect later.
    if (this.history.committed.length === 0) {
      await this.close(undefined)
      return
    }

    this.setState({ kind: 'encoding' })
    let blob: Blob
    try {
      blob = await this.encode()
    } catch (error) {
      this.setState({ kind: 'failed', message: messageOf(error, 'That image could not be prepared.') })
      return
    }

    this.setState({ kind: 'uploading' })
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const answer = parseReplacementAnswer(readJsonAnswer(
        await this.bridge.api.postBytes(
          apiPath(replacementPath({ taskId: this.input.taskId, attachmentId: this.input.attachmentId })),
          {
            bytes,
            type: this.input.mediaType,
            filename: annotatedFilename(this.input.filename, this.input.mediaType),
          },
          { signal: this.abort.signal },
        ),
      ))
      if (!answer || answer.taskId !== this.input.taskId) {
        throw new Error('The node answered with something this editor cannot use.')
      }
      // Storage is content addressed, so bytes identical to something this task already holds come back
      // as that attachment. An edit that changed nothing is therefore the source's own id, and there is
      // no swap to ask the composer for.
      if (answer.id === this.input.attachmentId) {
        await this.close({ kind: 'unchanged' })
        return
      }
      await this.close({
        kind: 'applied',
        expectedAttachmentId: this.input.attachmentId,
        replacementAttachmentId: answer.id,
      })
    } catch (error) {
      // The operations survive, so the reader can press Apply again once the node is back. Losing an
      // edit to a dropped connection is the failure this branch exists to prevent.
      this.setState({ kind: 'failed', message: messageOf(error, 'That image could not be saved.') })
    }
  }

  /** A second canvas, alive only for this call. The on-screen one is the source-sized render target and
   *  keeping a second permanently would double the largest allocation in the editor. */
  private async encode(): Promise<Blob> {
    const bitmap = this.bitmap
    if (!bitmap) throw new Error('There is no image to save.')
    const canvas = document.createElement('canvas')
    canvas.width = this.size.width
    canvas.height = this.size.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('This browser could not prepare the image.')
    rasterize(context, bitmap, this.size, this.history.committed)
    const blob = await new Promise<Blob | null>((resolve) => {
      // Never `toDataURL`: it would build a base64 string of the whole image in memory for no reason.
      canvas.toBlob(resolve, this.input.mediaType, exportQuality(this.input.mediaType))
    })
    // A `null` here is a real encoding failure, and uploading an empty body instead would store a
    // broken attachment under a name that says it is the reader's image.
    if (!blob) throw new Error('That image could not be encoded.')
    return blob
  }

  // ── Teardown ────────────────────────────────────────────────────────────────────────────────────

  private async close(result: EditorResult | undefined): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.sync()
    try {
      await this.bridge.ui.close(result)
    } finally {
      this.dispose()
    }
  }

  private dispose(): void {
    this.abort.abort()
    if (this.frame) cancelAnimationFrame(this.frame)
    this.frame = 0
    this.releasePointer()
    this.bitmap?.close()
    this.bitmap = null
  }
}

const messageOf = (error: unknown, fallback: string): string => {
  // Whatever this says goes on screen, so it may not carry a filename, a path, or anything the reader
  // typed. Node errors are already written for a person; anything else is replaced outright.
  const message = error instanceof Error ? error.message : ''
  return message && message.length <= 200 ? message : fallback
}

// ── Chrome ────────────────────────────────────────────────────────────────────────────────────────

type Ui = {
  stage: HTMLElement
  canvas: HTMLCanvasElement
  textEntry: HTMLTextAreaElement
  status: HTMLElement
  meta: HTMLElement
  tools: Record<Tool, HTMLButtonElement>
  colors: Record<EditorColor, HTMLButtonElement>
  sizes: Record<PenSize, HTMLButtonElement>
  undo: HTMLButtonElement
  redo: HTMLButtonElement
  reset: HTMLButtonElement
  retry: HTMLButtonElement
  cancel: HTMLButtonElement
  apply: HTMLButtonElement
}

function button(label: string, className?: string): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = label
  if (className) element.className = className
  return element
}

/** Lucide's paths (ISC licence), the set Acorn draws its own icons from, so these match the host's. */
const ICONS = {
  pen: [
    'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z',
    'm15 5 4 4',
  ],
  text: ['M12 4v16', 'M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2', 'M9 20h6'],
  undo: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11'],
  redo: ['m15 14 5-5-5-5', 'M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13'],
  reset: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'],
} satisfies Record<string, string[]>

/** The name moves to `aria-label` and the frame's own tooltip, so an icon is never the only label. */
function iconButton(label: string, icon: keyof typeof ICONS): HTMLButtonElement {
  const element = button('', 'icon')
  element.setAttribute('aria-label', label)
  element.dataset.tip = label
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of ICONS[icon]) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  element.append(svg)
  return element
}

/**
 * Built once, in code, because the alternative is `innerHTML` with a filename interpolated into it.
 * Everything is a real `<button>` with a real accessible name; the colour swatches carry their name as
 * a label rather than relying on the colour, and the pressed state is `aria-pressed` rather than a
 * class a screen reader cannot see.
 */
function buildUi(root: HTMLElement, input: EditorInput): Ui {
  const editor = document.createElement('div')
  editor.className = 'editor'

  const toolbar = document.createElement('div')
  toolbar.className = 'toolbar'
  toolbar.setAttribute('role', 'toolbar')
  toolbar.setAttribute('aria-label', 'Markup tools')

  const toolGroup = document.createElement('div')
  toolGroup.className = 'group'
  const tools = { pen: iconButton('Pen', 'pen'), text: iconButton('Text', 'text') } satisfies Record<Tool, HTMLButtonElement>
  toolGroup.append(tools.pen, tools.text)

  const colorGroup = document.createElement('div')
  colorGroup.className = 'group colors'
  colorGroup.setAttribute('role', 'group')
  colorGroup.setAttribute('aria-label', 'Colour')
  const colors = {} as Record<EditorColor, HTMLButtonElement>
  for (const name of COLOR_NAMES) {
    const swatch = button('', 'swatch')
    swatch.style.background = EDITOR_COLORS[name]
    // The name, not the hex. Colour is never the only label, and 'red' is what somebody would say.
    swatch.setAttribute('aria-label', name[0]!.toUpperCase() + name.slice(1))
    swatch.dataset.tip = swatch.getAttribute('aria-label')!
    colors[name] = swatch
    colorGroup.append(swatch)
  }

  const sizeGroup = document.createElement('div')
  sizeGroup.className = 'group'
  sizeGroup.setAttribute('role', 'group')
  sizeGroup.setAttribute('aria-label', 'Size')
  const sizes = {} as Record<PenSize, HTMLButtonElement>
  for (const size of SIZES) {
    sizes[size] = button(SIZE_LABELS[size])
    sizeGroup.append(sizes[size])
  }

  const historyGroup = document.createElement('div')
  historyGroup.className = 'group history'
  const undoButton = iconButton('Undo', 'undo')
  const redoButton = iconButton('Redo', 'redo')
  const resetButton = iconButton('Reset', 'reset')
  historyGroup.append(undoButton, redoButton, resetButton)

  toolbar.append(toolGroup, colorGroup, sizeGroup, historyGroup)

  const stage = document.createElement('div')
  stage.className = 'stage'
  const canvas = document.createElement('canvas')
  canvas.tabIndex = 0
  canvas.setAttribute('role', 'img')
  canvas.setAttribute('aria-label', `${input.filename}, with your markup`)
  canvas.setAttribute('aria-describedby', 'canvas-help')
  canvas.hidden = true
  const help = document.createElement('p')
  help.id = 'canvas-help'
  help.hidden = true
  help.textContent = 'Drag to draw with the pen. With the text tool, click to place a caption and press Command or Control and Enter to add it.'
  const textEntry = document.createElement('textarea')
  textEntry.className = 'text-entry'
  textEntry.rows = 1
  textEntry.hidden = true
  textEntry.setAttribute('aria-label', 'Caption text')
  const retry = button('Try again')
  retry.hidden = true
  stage.append(canvas, textEntry, retry)

  const footer = document.createElement('div')
  footer.className = 'footer'
  const meta = document.createElement('span')
  meta.className = 'meta'
  const status = document.createElement('span')
  status.className = 'status'
  // Polite, so a stroke committed while a screen reader is mid-sentence does not interrupt it, and
  // atomic so a change reads as one message rather than as a diff.
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')
  status.setAttribute('aria-atomic', 'true')
  const spacer = document.createElement('span')
  spacer.className = 'spacer'
  const cancel = button('Cancel')
  const apply = button('Apply', 'primary')
  footer.append(meta, status, spacer, cancel, apply)

  editor.append(toolbar, stage, help, footer)
  root.append(editor)

  return {
    stage, canvas, textEntry, status, meta, tools, colors, sizes,
    undo: undoButton, redo: redoButton, reset: resetButton, retry, cancel, apply,
  }
}
