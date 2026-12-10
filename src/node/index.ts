import type { CapabilityIdOf, NodePlugin } from 'acorn-plugin-types'
import { createAttachmentImageFetch } from './routes'

// A route adapter over `agents.draftAttachments`, and nothing else. No tables, no schedules, no state.
//
// Spelled as a cast because `acorn-plugin-types` is types only: an `import { AGENTS_DRAFT_ATTACHMENTS }`
// would have to resolve to a runtime that is not there. The type parameter is what keeps the cast
// honest — `require` comes back typed, so a change to the capability's shape is a compile error here
// rather than a surprise at runtime.
const AGENTS_DRAFT_ATTACHMENTS = 'agents.draftAttachments' as CapabilityIdOf<'agents.draftAttachments'>

export default {
  name: 'agent-attachment-image',
  init(ctx) {
    ctx.routes.fetch(
      createAttachmentImageFetch(() => ctx.capabilities.require(AGENTS_DRAFT_ATTACHMENTS)),
      { prefix: '', note: 'read and replace draft image attachments' },
    )
  },
} satisfies NodePlugin
