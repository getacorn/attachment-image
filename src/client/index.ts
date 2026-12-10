import { mountFrame, mountTree } from 'acorn-plugin-sdk'
import { solidTree } from 'acorn-plugin-sdk/remote'
import styles from './editor/editor.css?inline'
import { mountImageEditor } from './editor/mountImageEditor'
import { AttachmentPreview } from './preview/AttachmentPreview'

// One bundle, two runtimes. Acorn loads this file in a Web Worker to draw the composer preview as a
// tree, and in an iframe to draw the editor overlay.
//
// The branch is on `document` because that is the actual difference: a worker has no DOM, and a frame's
// handshake carries no tree port. Calling both would hang whichever one it was not.
//
// `styles` is inlined because a plugin origin serves exactly one script and there is no second asset a
// stylesheet could be fetched from.
if (typeof document === 'undefined') {
  mountTree({ attachmentPreview: solidTree(AttachmentPreview) })
} else {
  mountFrame({ styles }, (bridge, root) => mountImageEditor(bridge, root))
}
