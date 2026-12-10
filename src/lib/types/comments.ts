import type { ChannelType } from './channels'

/**
 * One public comment, as the comments tab shows it (comments tab decisions,
 * section 3): who, what, on which post, what went out, on which channel.
 */
export type CommentItem = {
  /** The comment's row in its comment thread (messages.id) */
  id: string
  /** The platform's comment id: the anchor the private conversation links back to */
  commentId: string | null
  text: string
  createdAt: string
  contactName: string | null
  contactIdentifier: string | null
  client: { id: string; name: string }
  channel: { id: string; type: ChannelType; name: string }
  /** The post on the platform, when it can be linked */
  postUrl: string | null
  /** The comment as Instagram has it now; null where the platform is not read (Facebook) */
  state: CommentState | null
  /** What went out under it from the account: the automatic reply, and any a person typed */
  replies: CommentReply[]
  /** What this user may do to the comment now. All false unless the media is the account's own */
  can: { reply: boolean; hide: boolean; delete: boolean }
  /** The private reply for THIS comment was sent (an earlier comment's DM is not this one's reply) */
  privateReplySent: boolean
  /** The person's private conversation on this channel, if there is one */
  dmConversationId: string | null
}

export type CommentFilters = { clientId?: string }

/**
 * visible, hidden: read from Instagram. deleted: deleted from here. gone:
 * Instagram no longer has it (deleted there, or with the comment above it).
 * unknown: it could not be read, so nothing is offered on it.
 */
export type CommentState = 'visible' | 'hidden' | 'deleted' | 'gone' | 'unknown'

/** A public reply from the account under a comment */
export type CommentReply = {
  /** Its row (messages.id) */
  id: string
  text: string
  createdAt: string
  state: CommentState | null
  /** Never hide: hiding has no effect on the media owner's own comment */
  canDelete: boolean
  /** Facebook alone: Instagram has no way to edit a comment */
  canEdit: boolean
}

/** Longer than the platform's limit for a reply: Instagram counts 1000 bytes, Facebook's send 1999 characters (send.ts) */
export function replyTooLong(platform: ChannelType, text: string) {
  return platform === 'instagram' ? new TextEncoder().encode(text.trim()).length > 1000 : text.trim().length > 1999
}

export type CommentActionError =
  | 'impersonating'
  | 'unauthorized'
  | 'forbidden'
  | 'notFound'
  | 'validation'
  | 'notOwnPost'
  | 'ownershipUnknown'
  | 'ownComment'
  /** Meta said no: nothing changed */
  | 'refused'
  /** No answer from Meta: it may or may not have happened */
  | 'unconfirmed'
  /** Meta accepted hide or unhide, and the comment still reads the other way */
  | 'noEffect'
  /** The reply is on the platform but was not saved here: do not post it again */
  | 'postedNotSaved'
  /** The edit is on Facebook but was not saved here */
  | 'editedNotSaved'
  /** The record of actions cannot be written: nothing was attempted */
  | 'unavailable'

export type CommentActionResult = { ok: true } | { ok: false; error: CommentActionError }

/** Where a private conversation began, when it began from a comment */
export type ConversationOrigin = { commentId: string | null }

/** The id a comment's row carries in the comments tab, for the link back from its conversation */
export function commentAnchor(commentId: string) {
  return `comment-${commentId.replace(/[^A-Za-z0-9_-]/g, '_')}`
}
