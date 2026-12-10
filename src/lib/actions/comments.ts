'use server'

import { revalidatePath } from 'next/cache'
import { canManage, getSession, isImpersonating } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { facebookPostOwnership } from '@/lib/meta/comments'
import { deleteFacebookComment, editFacebookComment, facebookReader, hideFacebookComment } from '@/lib/meta/facebook-moderation'
import { deleteInstagramComment, hideInstagramComment, instagramReader, type CommentRead, type MediaRead, type WriteResult } from '@/lib/meta/instagram-moderation'
import { postFacebookCommentReply, postInstagramCommentReply, type PublicReplyResult } from '@/lib/meta/send'
import { errorForLog } from '@/lib/log'
import { UUID_PATTERN } from '@/lib/types/clients'
import type { ChannelType } from '@/lib/types/channels'
import {
  replyTooLong,
  type CommentActionError,
  type CommentActionResult,
  type CommentFilters,
  type CommentItem,
  type CommentReply,
  type CommentState,
} from '@/lib/types/comments'

const LIST_LIMIT = 100
const COMMENTS_PATH = '/[locale]/dashboard/comments'
/** Reads of Instagram at a time, and how long a page render waits on all of them */
const READS_AT_ONCE = 10
const READ_DEADLINE_MS = 6_000

/*
 * THE COMMENTS TAB (comments tab decisions, 1 to 3). A public comment lives in
 * its author's comment thread (conversations.thread 'comments',
 * src/lib/meta/comments.ts): one row per comment (role 'user', metadata.comment
 * the platform's ids, metadata.privateReply what its private reply did), and
 * one per public reply we posted (role 'assistant', metadata.commentReply
 * naming the comment it answered). The private conversation a private reply
 * opened is found by its opener, whose metadata.origin.commentId names the
 * comment: NOT by the commenter's id, because that conversation is keyed by
 * the id Meta answered the send with, and on Facebook that is another id
 * (src/lib/meta/comments.ts, openDm). A person's later comments, whose private
 * reply was skipped because one was already open, link to that same
 * conversation: it is their thread's. Everything is read under the user's
 * RLS; only what Meta is asked needs the channel's token, read with the
 * service role.
 *
 * A public reply a person types here is a row too (role 'agent', sender_id,
 * metadata.commentReply). Role 'agent' keeps it out of the automatic reply's
 * one-per-person-per-post count, which reads 'assistant' rows alone.
 *
 * LIVE STATE. On every load the platform is asked whether each comment and
 * reply listed is visible, hidden or gone, so what was done inside Instagram
 * or Facebook shows. A load writes nothing but the Facebook post-author cache.
 *
 * MODERATION (reply, hide, unhide, delete, and on Facebook the edit of our own
 * reply): a manager's click and nothing else, only on the account's own posts,
 * checked again on the server from our row: the browser names a row of ours,
 * never a Meta id. Hidden and deleted rows are kept and marked
 * (metadata.moderation). Every attempt is recorded in meta_comment_actions
 * and logged. One object per platform (PLATFORMS): what differs is there.
 */

type Moderation = { hidden?: boolean; deletedAt?: string; editedAt?: string }

type Args = { supabase: ReturnType<typeof createAdminClient>; channelId: string; commentId: string }

type ModerationPlatform = {
  reader(
    supabase: Args['supabase'],
    channelId: string,
    deadline?: AbortSignal
  ): Promise<{ accountId: string | null; post(postId: string): Promise<MediaRead>; comment(commentId: string): Promise<CommentRead> }>
  hide(args: Args & { hide: boolean }): Promise<WriteResult>
  remove(args: Args): Promise<WriteResult>
  reply(args: Args & { body: string }): Promise<PublicReplyResult>
  /** Our own reply's text. Absent where the platform cannot */
  edit?(args: Args & { body: string }): Promise<WriteResult>
}

const PLATFORMS: Partial<Record<ChannelType, ModerationPlatform>> = {
  instagram: {
    async reader(supabase, channelId, deadline) {
      const reader = await instagramReader(supabase, channelId, deadline)
      return { accountId: reader.accountId, post: reader.media, comment: reader.comment }
    },
    hide: hideInstagramComment,
    remove: deleteInstagramComment,
    reply: postInstagramCommentReply,
  },
  facebook: {
    async reader(supabase, channelId, deadline) {
      const reader = await facebookReader(supabase, channelId, deadline)
      const pageId = reader.accountId
      return {
        accountId: pageId,
        async post(postId) {
          const owned = pageId ? await facebookPostOwnership(supabase, { channelId, pageId, postId, deadline }) : null
          return { ownership: owned === null ? null : owned ? 'own' : 'not_own', permalink: null }
        },
        comment: reader.comment,
      }
    },
    hide: hideFacebookComment,
    remove: deleteFacebookComment,
    reply: postFacebookCommentReply,
    edit: editFacebookComment,
  },
}

/** A comment's post, as its row names it: Facebook's postId; Instagram's mediaId (and postId on a reply's row) */
const postIdOf = (context: { postId?: string | null; mediaId?: string | null } | null | undefined) => context?.postId ?? context?.mediaId ?? null

/** Not a reply inside another comment's thread. A top-level Facebook comment's parent is its post */
const isTopLevel = (context: { parentId?: string | null; postId?: string | null } | null | undefined) => !context?.parentId || context.parentId === context.postId

type CommentRow = {
  id: string
  content: string
  created_at: string
  comment: { commentId?: string | null; postId?: string | null; mediaId?: string | null; parentId?: string | null } | null
  privateReply: string | null
  moderation: Moderation | null
  conversation: {
    id: string
    contact_name: string | null
    contact_identifier: string | null
    client: { id: string; name: string }
    channel: { id: string; type: ChannelType; name: string }
  }
}

type ReplyRow = {
  id: string
  content: string
  created_at: string
  reply: { commentId?: string | null; replyId?: string | null } | null
  moderation: Moderation | null
}

export async function getComments(filters: CommentFilters = {}): Promise<CommentItem[]> {
  const { supabase, profile } = await getSession()
  if (!profile) return []

  let query = supabase
    .from('messages')
    .select(
      `id, content, created_at, comment:metadata->comment, privateReply:metadata->>privateReply, moderation:metadata->moderation,
       conversation:conversations!inner(id, contact_name, contact_identifier, thread,
         client:clients!inner(id, name), channel:channels!inner(id, type, name))`
    )
    .eq('role', 'user')
    .eq('conversation.thread', 'comments')
    .order('created_at', { ascending: false })
    .limit(LIST_LIMIT)
  if (filters.clientId) query = query.eq('conversation.client_id', filters.clientId)

  const { data, error } = await query.returns<CommentRow[]>()
  if (error) throw new Error(`Failed to load comments: ${error.code}`)
  if (data.length === 0) return []

  const threadIds = [...new Set(data.map((row) => row.conversation.id))]
  const clientIds = [...new Set(data.map((row) => row.conversation.client.id))]

  const [replies, dms] = await Promise.all([
    // The account's public replies in these threads, automatic and typed
    supabase
      .from('messages')
      .select('id, content, created_at, reply:metadata->commentReply, moderation:metadata->moderation, conversation:conversations!inner(client_id)')
      .in('role', ['assistant', 'agent'])
      .in('conversation_id', threadIds)
      .in('conversation.client_id', clientIds)
      .order('seq', { ascending: true })
      .returns<ReplyRow[]>(),
    privateConversations(supabase, threadIds),
  ])
  if (replies.error) throw new Error(`Failed to load comment replies: ${replies.error.code}`)

  const repliesTo = new Map<string, ReplyRow[]>()
  for (const row of replies.data) {
    const commentId = row.reply?.commentId
    if (commentId) repliesTo.set(commentId, [...(repliesTo.get(commentId) ?? []), row])
  }

  const live = await readPlatforms(data, repliesTo)
  const mayModerate = canManage(profile) && !(await isImpersonating())

  return data.map((row) => {
    const { conversation } = row
    const commentId = row.comment?.commentId ?? null
    const platform = PLATFORMS[conversation.channel.type]
    const postId = postIdOf(row.comment)
    const post = postId ? live.posts.get(postId) : undefined
    const ours = mayModerate && !!platform && post?.ownership === 'own'
    const stateOf = (platformId: string | null | undefined, moderation: Moderation | null): CommentState | null => {
      if (!platform) return null
      if (moderation?.deletedAt) return 'deleted'
      return (platformId ? live.comments.get(platformId)?.state : undefined) ?? 'unknown'
    }
    const state = stateOf(commentId, row.moderation)
    const present = state === 'visible' || state === 'hidden'
    return {
      id: row.id,
      commentId,
      text: row.content,
      createdAt: row.created_at,
      contactName: conversation.contact_name,
      contactIdentifier: conversation.contact_identifier,
      client: conversation.client,
      channel: conversation.channel,
      postUrl: postUrl(conversation.channel.type, row.comment, post),
      state,
      replies: (commentId ? (repliesTo.get(commentId) ?? []) : []).map((reply): CommentReply => {
        const replyState = stateOf(reply.reply?.replyId, reply.moderation)
        const now = reply.reply?.replyId ? live.comments.get(reply.reply.replyId) : undefined
        const there = ours && (replyState === 'visible' || replyState === 'hidden')
        return {
          id: reply.id,
          // As the platform has it now, where it says: an edit made there shows here
          text: (now && 'message' in now ? now.message : undefined) ?? reply.content,
          createdAt: reply.created_at,
          state: replyState,
          canDelete: there,
          canEdit: there && !!platform?.edit,
        }
      }),
      can: {
        // Replies go on a top-level comment; one on a hidden comment is not offered
        reply: ours && state === 'visible' && isTopLevel(row.comment),
        hide: ours && present,
        delete: ours && present,
      },
      privateReplySent: row.privateReply === 'sent',
      dmConversationId: dms.get(conversation.id) ?? null,
    }
  })
}

type Supabase = Awaited<ReturnType<typeof getSession>>['supabase']

/**
 * Each comment thread's private conversation: the comments in it whose private
 * reply was sent, then the openers that name those comments. Thread id → DM id.
 */
async function privateConversations(supabase: Supabase, threadIds: string[]): Promise<Map<string, string>> {
  const { data: opened, error } = await supabase
    .from('messages')
    .select('conversation_id, commentId:metadata->comment->>commentId')
    .in('conversation_id', threadIds)
    .eq('role', 'user')
    .eq('metadata->>privateReply', 'sent')
    .returns<{ conversation_id: string; commentId: string | null }[]>()
  if (error) throw new Error(`Failed to load comment private replies: ${error.code}`)
  const threadOf = new Map(opened.filter((row) => row.commentId).map((row) => [row.commentId!, row.conversation_id]))
  if (threadOf.size === 0) return new Map()

  const { data: openers, error: openersError } = await supabase
    .from('messages')
    .select('conversation_id, commentId:metadata->origin->>commentId')
    .in('metadata->origin->>commentId', [...threadOf.keys()])
    .returns<{ conversation_id: string; commentId: string | null }[]>()
  if (openersError) throw new Error(`Failed to load comment conversations: ${openersError.code}`)
  const dms = new Map<string, string>()
  for (const opener of openers) {
    const thread = opener.commentId ? threadOf.get(opener.commentId) : undefined
    if (thread) dms.set(thread, opener.conversation_id)
  }
  return dms
}

/** A Facebook post id is "{page id}_{post id}": the post's own page on facebook.com. Instagram's come with the media's read */
function postUrl(type: ChannelType, comment: CommentRow['comment'], media: MediaRead | undefined): string | null {
  if (type === 'facebook' && comment?.postId) {
    const [pageId, postId] = comment.postId.split('_')
    return pageId && postId && /^[0-9]+$/.test(pageId) && /^[0-9]+$/.test(postId) ? `https://www.facebook.com/${pageId}/posts/${postId}` : null
  }
  return type === 'instagram' ? (media?.permalink ?? null) : null
}

/**
 * What the platforms say now about the posts and comments listed. One read per
 * post and per comment, so one that fails costs only itself; what is not read
 * by the deadline is unknown.
 */
async function readPlatforms(rows: CommentRow[], repliesTo: Map<string, ReplyRow[]>) {
  const posts = new Map<string, MediaRead>()
  const comments = new Map<string, CommentRead>()
  const listed = rows.filter((row) => PLATFORMS[row.conversation.channel.type])
  if (listed.length === 0) return { posts, comments }

  const admin = createAdminClient()
  const deadline = AbortSignal.timeout(READ_DEADLINE_MS)
  const channels = new Map(listed.map((row) => [row.conversation.channel.id, row.conversation.channel.type]))
  const readers = new Map(await Promise.all([...channels].map(async ([id, type]) => [id, await PLATFORMS[type]!.reader(admin, id, deadline)] as const)))

  const reads = new Map<string, () => Promise<void>>()
  for (const row of listed) {
    const reader = readers.get(row.conversation.channel.id)!
    const postId = postIdOf(row.comment)
    if (postId) reads.set(`post:${postId}`, async () => void posts.set(postId, await reader.post(postId)))
    const commentId = row.comment?.commentId
    if (!commentId) continue
    const targets = [
      { id: commentId, moderation: row.moderation },
      ...(repliesTo.get(commentId) ?? []).map((reply) => ({ id: reply.reply?.replyId, moderation: reply.moderation })),
    ]
    for (const { id, moderation } of targets) {
      // Deleted from here: there is nothing to ask about
      if (id && !moderation?.deletedAt) reads.set(`comment:${id}`, async () => void comments.set(id, await reader.comment(id)))
    }
  }

  const queue = [...reads.values()]
  await Promise.all(Array.from({ length: READS_AT_ONCE }, async () => {
    for (let read = queue.shift(); read; read = queue.shift()) await read()
  }))
  return { posts, comments }
}

type Target = {
  actorId: string
  clientId: string
  channelId: string
  channelType: ChannelType
  platform: ModerationPlatform
  conversationId: string
  rowId: string
  /** Our own reply, not the visitor's comment */
  own: boolean
  /** The id on the platform of the comment or reply this row is */
  platformId: string
  postId: string
  topLevel: boolean
}

type TargetRow = {
  id: string
  role: string
  metadata: {
    comment?: { commentId?: string | null; postId?: string | null; mediaId?: string | null; parentId?: string | null }
    commentReply?: { replyId?: string | null; postId?: string | null; mediaId?: string | null }
    moderation?: Moderation
  } | null
  conversation: { id: string; channel: { id: string; type: ChannelType } }
}

/**
 * Every check before Meta is asked to change anything. The row is read from
 * our database, never taken from the browser. `refuse` is what the action
 * itself rules out, answered before Meta is asked anything at all.
 */
async function moderationTarget(
  clientId: string,
  rowId: string,
  refuse?: (target: Pick<Target, 'own' | 'topLevel' | 'channelType' | 'platform'>) => CommentActionError | null
): Promise<{ ok: true; target: Target } | { ok: false; error: CommentActionError }> {
  // Whatever stopped it, the list is read again: what was offered may be stale
  const no = (error: CommentActionError) => {
    revalidatePath(COMMENTS_PATH, 'page')
    return { ok: false as const, error }
  }
  if (await isImpersonating()) return no('impersonating')
  const { supabase, profile } = await getSession()
  if (!profile) return no('unauthorized')
  if (!canManage(profile)) return no('forbidden')
  if (!UUID_PATTERN.test(clientId) || !UUID_PATTERN.test(rowId)) return no('notFound')

  // Under the user's RLS: a client they cannot reach has no such row
  const { data: row, error } = await supabase
    .from('messages')
    .select('id, role, metadata, conversation:conversations!inner(id, client_id, thread, channel:channels!inner(id, type))')
    .eq('id', rowId)
    .eq('conversation.client_id', clientId)
    .eq('conversation.thread', 'comments')
    .maybeSingle<TargetRow>()
  if (error) throw new Error(`Failed to load the comment: ${error.code}`)
  const channelType = row?.conversation.channel.type
  const platform = channelType ? PLATFORMS[channelType] : undefined
  if (!row || !channelType || !platform) return no('notFound')

  const own = row.role !== 'user'
  const context = own ? row.metadata?.commentReply : row.metadata?.comment
  const platformId = own ? row.metadata?.commentReply?.replyId : row.metadata?.comment?.commentId
  const postId = postIdOf(context)
  if (!platformId || row.metadata?.moderation?.deletedAt) return no('notFound')
  const topLevel = !own && isTopLevel(row.metadata?.comment)
  const refused = refuse?.({ own, topLevel, channelType, platform })
  if (refused) return no(refused)
  if (!postId) return no('ownershipUnknown')

  const channelId = row.conversation.channel.id
  const admin = createAdminClient()
  const { ownership } = await (await platform.reader(admin, channelId)).post(postId)
  if (ownership !== 'own') return no(ownership === null ? 'ownershipUnknown' : 'notOwnPost')

  // Nothing is changed that cannot be recorded
  const { error: auditError } = await admin.from('meta_comment_actions').select('id').eq('client_id', clientId).limit(1)
  if (auditError) {
    console.error('[comments] the record of actions cannot be read', { clientId, error: errorForLog(auditError) })
    return no('unavailable')
  }

  return {
    ok: true,
    target: { actorId: profile.id, clientId, channelId, channelType, platform, conversationId: row.conversation.id, rowId, own, platformId, postId, topLevel },
  }
}

/** The attempt, kept and logged: who, which comment, what, and Meta's answer */
async function recordAction(target: Target, action: 'reply' | 'edit' | 'hide' | 'unhide' | 'delete', ok: boolean, response: unknown) {
  const { actorId, clientId, channelId, platformId } = target
  console.info('[comments] moderation', { actorId, clientId, channelId, commentId: platformId, action, ok, response: JSON.stringify(response ?? null) })
  const { error } = await createAdminClient()
    .from('meta_comment_actions')
    .insert({ client_id: clientId, channel_id: channelId, actor_id: actorId, comment_id: platformId, action, ok, response: response ?? null })
  if (error) console.error('[comments] recording the action failed', { clientId, commentId: platformId, action, error: errorForLog(error) })
}

/** What was done, on the row itself, beside whatever else its metadata holds by now. `content`: an edited reply's text */
async function markRow(target: Target, moderation: Moderation, content?: string) {
  const admin = createAdminClient()
  const { data, error } = await admin
    .from('messages')
    .select('metadata')
    .eq('id', target.rowId)
    .eq('conversation_id', target.conversationId)
    .single<{ metadata: Record<string, unknown> & { moderation?: Moderation } }>()
  const { error: updateError } = error
    ? { error }
    : await admin
        .from('messages')
        .update({ metadata: { ...data.metadata, moderation: { ...data.metadata.moderation, ...moderation } }, ...(content !== undefined ? { content } : {}) })
        .eq('id', target.rowId)
        .eq('conversation_id', target.conversationId)
  if (updateError) console.error('[comments] marking the row failed', { clientId: target.clientId, commentId: target.platformId, error: errorForLog(updateError) })
  return !updateError
}

const failureOf = (result: WriteResult): CommentActionError => (result.status === null ? 'unconfirmed' : 'refused')

export async function setCommentHidden(clientId: string, rowId: string, hide: boolean): Promise<CommentActionResult> {
  if (typeof hide !== 'boolean') return { ok: false, error: 'validation' }
  // Hiding has no effect on the owner's own comment: never offered, and never sent
  const checked = await moderationTarget(clientId, rowId, ({ own }) => (own ? 'ownComment' : null))
  if (!checked.ok) return checked
  const { target } = checked
  const admin = createAdminClient()
  const reader = await target.platform.reader(admin, target.channelId)
  const before = await reader.comment(target.platformId)
  if (before.state === 'gone') {
    revalidatePath(COMMENTS_PATH, 'page')
    return { ok: false, error: 'notFound' }
  }
  if (before.state !== 'unknown' && before.fromId === reader.accountId) return { ok: false, error: 'ownComment' }

  const result = await target.platform.hide({ supabase: admin, channelId: target.channelId, commentId: target.platformId, hide })
  await recordAction(target, hide ? 'hide' : 'unhide', result.ok, result.response)

  // The row takes what the platform says now, whatever the write answered
  const after = await reader.comment(target.platformId)
  if (after.state === 'visible' || after.state === 'hidden') await markRow(target, { hidden: after.state === 'hidden' })
  revalidatePath(COMMENTS_PATH, 'page')
  if (!result.ok) return { ok: false, error: failureOf(result) }
  if (after.state === (hide ? 'visible' : 'hidden')) return { ok: false, error: 'noEffect' }
  return { ok: true }
}

export async function deleteComment(clientId: string, rowId: string): Promise<CommentActionResult> {
  const checked = await moderationTarget(clientId, rowId)
  if (!checked.ok) return checked
  const { target } = checked
  const result = await target.platform.remove({ supabase: createAdminClient(), channelId: target.channelId, commentId: target.platformId })
  await recordAction(target, 'delete', result.ok, result.response)
  // Only Meta's yes marks a row deleted. What else went with it shows on the next read
  if (result.ok) await markRow(target, { deletedAt: new Date().toISOString() })
  revalidatePath(COMMENTS_PATH, 'page')
  return result.ok ? { ok: true } : { ok: false, error: failureOf(result) }
}

/** The text of our own published reply, changed. Facebook alone, and never a visitor's comment */
export async function editReply(clientId: string, rowId: string, content: string): Promise<CommentActionResult> {
  const text = typeof content === 'string' ? content.trim() : ''
  if (!text) return { ok: false, error: 'validation' }
  const checked = await moderationTarget(clientId, rowId, ({ own, platform, channelType }) =>
    !own || !platform.edit || replyTooLong(channelType, text) ? 'validation' : null
  )
  if (!checked.ok) return checked
  const { target } = checked
  const admin = createAdminClient()
  const reader = await target.platform.reader(admin, target.channelId)
  const before = await reader.comment(target.platformId)
  // A comment another account wrote is not ours to change, whatever our row says
  if (before.state === 'gone' || (before.state !== 'unknown' && before.fromId !== null && before.fromId !== reader.accountId)) {
    revalidatePath(COMMENTS_PATH, 'page')
    return { ok: false, error: 'notFound' }
  }

  const result = await target.platform.edit!({ supabase: admin, channelId: target.channelId, commentId: target.platformId, body: text })
  await recordAction(target, 'edit', result.ok, result.response)
  if (!result.ok) {
    revalidatePath(COMMENTS_PATH, 'page')
    return { ok: false, error: failureOf(result) }
  }

  // Read again under the id we hold: it must still be the comment, with the new text
  const after = await reader.comment(target.platformId)
  if (after.state === 'gone') console.error('[comments] an edited reply is no longer under its id', { clientId, commentId: target.platformId })
  const kept = after.state !== 'gone' && !('message' in after && after.message !== undefined && after.message !== text)
  const saved = kept ? await markRow(target, { editedAt: new Date().toISOString() }, text) : true
  revalidatePath(COMMENTS_PATH, 'page')
  if (!kept) return { ok: false, error: after.state === 'gone' ? 'notFound' : 'noEffect' }
  return saved ? { ok: true } : { ok: false, error: 'editedNotSaved' }
}

/** A public reply typed by a person. The model writes nothing here */
export async function replyToComment(clientId: string, rowId: string, content: string): Promise<CommentActionResult> {
  const text = typeof content === 'string' ? content.trim() : ''
  if (!text) return { ok: false, error: 'validation' }
  const checked = await moderationTarget(clientId, rowId, ({ topLevel, channelType }) => (!topLevel || replyTooLong(channelType, text) ? 'validation' : null))
  if (!checked.ok) return checked
  const { target } = checked

  const admin = createAdminClient()
  const posted = await target.platform.reply({ supabase: admin, channelId: target.channelId, commentId: target.platformId, body: text })
  await recordAction(target, 'reply', posted.kind === 'posted', 'response' in posted ? posted.response : posted)
  revalidatePath(COMMENTS_PATH, 'page')
  if (posted.kind !== 'posted') return { ok: false, error: posted.kind === 'failed' && posted.status === null ? 'unconfirmed' : 'refused' }

  const { error } = await admin.from('messages').insert({
    conversation_id: target.conversationId,
    role: 'agent',
    sender_id: target.actorId,
    content: text,
    metadata: { transport: target.channelType, commentReply: { commentId: target.platformId, postId: target.postId, replyId: posted.commentId } },
  })
  if (error) {
    console.error('[comments] storing a typed reply failed', { clientId, commentId: target.platformId, error: errorForLog(error) })
    return { ok: false, error: 'postedNotSaved' }
  }
  return { ok: true }
}
