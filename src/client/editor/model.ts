/**
 * The edit model: everything the image editor knows that is not a canvas, a pointer, or a network
 * call. Plain functions over plain data, so the awkward parts (coordinate mapping under a scaled
 * canvas, history caps, filename suffixes) can be tested without a DOM.
 *
 * The source bitmap is never modified. An edit is a list of operations replayed over the original on
 * every render and once more at export, which is why undo is free and why history costs bytes rather
 * than megabytes. Snapshot-based undo would cost about 160 MiB per step at the 40 MP ceiling below.
 */

import type { EditorMediaType } from '../../shared/wire'

/** A point in source-image pixels. Never CSS pixels: the canvas is displayed at an arbitrary size. */
export type ImagePoint = { x: number; y: number }

/** Closed set. A colour is a name the editor knows, not CSS handed in from somewhere else. */
export const EDITOR_COLORS = {
  black: '#000000',
  white: '#ffffff',
  red: '#e5484d',
  yellow: '#ffe629',
  green: '#46a758',
  blue: '#0090ff',
} as const

export type EditorColor = keyof typeof EDITOR_COLORS

export type StrokeOperation = {
  kind: 'stroke'
  color: EditorColor
  width: number
  points: ImagePoint[]
}

export type TextOperation = {
  kind: 'text'
  color: EditorColor
  size: number
  at: ImagePoint
  text: string
}

export type EditOperation = StrokeOperation | TextOperation

export type EditorHistory = {
  committed: EditOperation[]
  undone: EditOperation[]
}

// Decoded-size ceilings. The 10 MiB cap on the stored attachment does not bound these: a very
// compressible PNG can be small on disk and enormous once decoded to RGBA.
export const MAX_DIMENSION = 8_192
export const MAX_AREA = 40_000_000

// History ceilings. Each one is a refusal the user is told about, never a silent truncation, because
// an export that quietly dropped the last stroke is worse than one that would not start.
export const MAX_OPERATIONS = 1_000
export const MAX_STROKE_POINTS = 20_000
export const MAX_TEXT_LENGTH = 2_000

export type SourceRefusal = 'empty' | 'too-wide' | 'too-large'

/**
 * Whether a decoded bitmap may be edited at all. Called before the working canvas is allocated,
 * because the allocation itself is the thing that hurts.
 */
export function refuseSource(width: number, height: number): SourceRefusal | null {
  if (!(width > 0) || !(height > 0)) return 'empty'
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) return 'too-wide'
  if (width * height > MAX_AREA) return 'too-large'
  return null
}

export type PenSize = 'small' | 'medium' | 'large'

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))

/**
 * Pen widths in image pixels, scaled off the shorter side so a stroke looks the same weight on a
 * phone screenshot and on a 4K capture. The resolved number is stored on each operation, so changing
 * the active preset later does not rewrite history.
 */
export function penWidths(width: number, height: number): Record<PenSize, number> {
  const short = Math.min(width, height)
  return {
    small: clamp(Math.round(short * 0.002), 2, 12),
    medium: clamp(Math.round(short * 0.005), 4, 32),
    large: clamp(Math.round(short * 0.012), 8, 72),
  }
}

/**
 * Text sizes in image pixels, on the same shorter-side scaling as the pen and for the same reason: a
 * caption has to stay legible on a phone screenshot and stay proportionate on a 4K capture. Larger
 * multipliers than the pen because a letter needs height where a line needs only width.
 */
export function textSizes(width: number, height: number): Record<PenSize, number> {
  const short = Math.min(width, height)
  return {
    small: clamp(Math.round(short * 0.02), 10, 48),
    medium: clamp(Math.round(short * 0.035), 14, 96),
    large: clamp(Math.round(short * 0.06), 20, 200),
  }
}

export const emptyHistory = (): EditorHistory => ({ committed: [], undone: [] })

export type CommitResult =
  | { ok: true; history: EditorHistory }
  | { ok: false; reason: 'too-many-operations' }

/** Committing clears the redo stack: the branch the user walked away from is gone. */
export function commit(history: EditorHistory, operation: EditOperation): CommitResult {
  if (history.committed.length >= MAX_OPERATIONS) return { ok: false, reason: 'too-many-operations' }
  return { ok: true, history: { committed: [...history.committed, operation], undone: [] } }
}

export function undo(history: EditorHistory): EditorHistory {
  const last = history.committed.at(-1)
  if (!last) return history
  return { committed: history.committed.slice(0, -1), undone: [...history.undone, last] }
}

export function redo(history: EditorHistory): EditorHistory {
  const last = history.undone.at(-1)
  if (!last) return history
  return { committed: [...history.committed, last], undone: history.undone.slice(0, -1) }
}

export const reset = (): EditorHistory => emptyHistory()

export const canUndo = (history: EditorHistory): boolean => history.committed.length > 0
export const canRedo = (history: EditorHistory): boolean => history.undone.length > 0

/**
 * The distance below which a new pointer sample is dropped. Scaled to the pen so a fat stroke does
 * not store hundreds of points the rasterizer cannot distinguish, with a floor so a hairline pen
 * still records a curve.
 */
export const pointThreshold = (width: number): number => Math.max(0.5, width / 8)

/**
 * Add a pointer sample to the stroke being drawn. Returns the same array when the sample is too
 * close to the previous one or the cap is reached, so the caller can treat identity as "nothing
 * changed" and skip a render.
 */
export function appendStrokePoint(
  points: readonly ImagePoint[],
  next: ImagePoint,
  width: number,
): readonly ImagePoint[] {
  if (points.length >= MAX_STROKE_POINTS) return points
  const last = points.at(-1)
  if (last) {
    const threshold = pointThreshold(width)
    if (Math.hypot(next.x - last.x, next.y - last.y) < threshold) return points
  }
  return [...points, next]
}

/**
 * Turn the in-progress samples into an operation. A single point is a dot rather than nothing: a tap
 * with the pen is a mark the user meant to make.
 */
export function finishStroke(
  points: readonly ImagePoint[],
  color: EditorColor,
  width: number,
): StrokeOperation | null {
  if (points.length === 0) return null
  return { kind: 'stroke', color, width, points: [...points] }
}

export type TextRefusal = 'empty' | 'too-long'

export type TextResult = { ok: true; operation: TextOperation } | { ok: false; reason: TextRefusal }

/**
 * Text is capped in Unicode scalar values rather than UTF-16 units, so the limit means the same
 * thing for an emoji as for a letter.
 */
export function buildText(input: {
  text: string
  color: EditorColor
  size: number
  at: ImagePoint
}): TextResult {
  const text = input.text.replace(/\s+$/u, '')
  if (text.trim() === '') return { ok: false, reason: 'empty' }
  if ([...text].length > MAX_TEXT_LENGTH) return { ok: false, reason: 'too-long' }
  return { ok: true, operation: { kind: 'text', color: input.color, size: input.size, at: input.at, text } }
}

/** Text is rasterized line by line. Explicit newlines are honoured and nothing is wrapped. */
export const textLines = (operation: TextOperation): string[] => operation.text.split('\n')

/**
 * Map a pointer's client coordinates into image space. `rect` must be the displayed canvas, which is
 * what keeps this correct under zoom, letterboxing, and fractional device pixel ratios. Out-of-bounds
 * pointers clamp to the edge rather than drawing off-image, which is what a pointer that leaves the
 * canvas mid-stroke does.
 */
export function toImagePoint(
  client: { x: number; y: number },
  rect: { left: number; top: number; width: number; height: number },
  size: { width: number; height: number },
): ImagePoint {
  if (!(rect.width > 0) || !(rect.height > 0)) return { x: 0, y: 0 }
  return {
    x: clamp(((client.x - rect.left) * size.width) / rect.width, 0, size.width),
    y: clamp(((client.y - rect.top) * size.height) / rect.height, 0, size.height),
  }
}

/** The inverse, for parking the text textarea over the spot the user clicked. */
export function toClientPoint(
  point: ImagePoint,
  rect: { left: number; top: number; width: number; height: number },
  size: { width: number; height: number },
): { x: number; y: number } {
  if (!(size.width > 0) || !(size.height > 0)) return { x: rect.left, y: rect.top }
  return {
    x: rect.left + (point.x * rect.width) / size.width,
    y: rect.top + (point.y * rect.height) / size.height,
  }
}

const SUFFIX = '-annotated'

/**
 * Name the export. The suffix is stripped before it is added so a third edit is still
 * `shot-annotated.png` rather than `shot-annotated-annotated-annotated.png`. The extension follows
 * the media type, because a PNG edited as a PNG should not keep a `.jpg` name it arrived with.
 */
export function annotatedFilename(source: string, mediaType: EditorMediaType): string {
  const extension = mediaType === 'image/png' ? '.png' : '.jpg'
  const dot = source.lastIndexOf('.')
  const base = dot > 0 ? source.slice(0, dot) : source
  const trimmed = base.endsWith(SUFFIX) ? base.slice(0, -SUFFIX.length) : base
  return `${trimmed || 'image'}${SUFFIX}${extension}`
}

/** JPEG stays JPEG and PNG stays PNG. Changing format to fit a size limit is the user's call. */
export const exportQuality = (mediaType: EditorMediaType): number | undefined =>
  mediaType === 'image/jpeg' ? 0.92 : undefined

/**
 * The slice of a 2D context the replay uses. Narrower than the real thing so a test can record calls
 * without a canvas, and so nothing here can reach for a DOM API by accident.
 *
 * The two style properties carry the canvas union rather than `string`, which is the only reason this
 * type mentions a DOM name at all. A property type is invariant, so narrowing them to what `rasterize`
 * actually assigns would make a real `CanvasRenderingContext2D` unassignable to this — and a cast at
 * the call site would be a worse trade: it would also hide the day one of these members is renamed.
 */
export type RenderTarget = {
  save(): void
  restore(): void
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void
  clearRect(x: number, y: number, w: number, h: number): void
  drawImage(source: unknown, x: number, y: number, w: number, h: number): void
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  arc(x: number, y: number, radius: number, start: number, end: number): void
  stroke(): void
  fill(): void
  fillText(text: string, x: number, y: number): void
  lineWidth: number
  strokeStyle: string | CanvasGradient | CanvasPattern
  fillStyle: string | CanvasGradient | CanvasPattern
  lineCap: string
  lineJoin: string
  font: string
  textBaseline: string
}

export const FONT_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'

/** Line box as a multiple of the operation's font size. Fixed, so rendering is reproducible. */
export const LINE_HEIGHT = 1.25

/**
 * Replay the base image and every committed operation. Deterministic for a given bitmap, size, and
 * operation list, which is what lets the on-screen preview and the exported bytes be the same
 * function rather than two implementations that drift.
 */
export function rasterize(
  target: RenderTarget,
  base: unknown,
  size: { width: number; height: number },
  operations: readonly EditOperation[],
): void {
  target.setTransform(1, 0, 0, 1, 0, 0)
  target.clearRect(0, 0, size.width, size.height)
  target.drawImage(base, 0, 0, size.width, size.height)
  for (const operation of operations) {
    if (operation.kind === 'stroke') drawStroke(target, operation)
    else drawText(target, operation)
  }
}

function drawStroke(target: RenderTarget, operation: StrokeOperation): void {
  const [first, ...rest] = operation.points
  if (!first) return
  target.save()
  target.lineCap = 'round'
  target.lineJoin = 'round'
  target.lineWidth = operation.width
  target.strokeStyle = EDITOR_COLORS[operation.color]
  target.fillStyle = EDITOR_COLORS[operation.color]
  if (rest.length === 0) {
    // A dot. Stroking a zero-length path draws nothing with a round cap in some engines, so fill a
    // circle of the pen's radius instead of relying on that.
    target.beginPath()
    target.arc(first.x, first.y, operation.width / 2, 0, Math.PI * 2)
    target.fill()
  } else {
    target.beginPath()
    target.moveTo(first.x, first.y)
    for (const point of rest) target.lineTo(point.x, point.y)
    target.stroke()
  }
  target.restore()
}

function drawText(target: RenderTarget, operation: TextOperation): void {
  target.save()
  target.font = `${operation.size}px ${FONT_STACK}`
  target.textBaseline = 'top'
  target.fillStyle = EDITOR_COLORS[operation.color]
  const step = operation.size * LINE_HEIGHT
  textLines(operation).forEach((line, index) => {
    target.fillText(line, operation.at.x, operation.at.y + index * step)
  })
  target.restore()
}
