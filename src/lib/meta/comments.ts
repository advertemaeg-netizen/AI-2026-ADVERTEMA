import 'server-only'
import { randomInt } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { COMMENT_PRIVATE_OPENER_AR, COMMENT_PUBLIC_INVITE_AR, COMMENT_PUBLIC_SENT_AR } from '@/lib/meta/comment-strings-ar'
import { conversationFor, isLive, type InboundChannel } from '@/lib/meta/inbound'
import { instagramReader } from '@/lib/meta/instagram-moderation'
import {
  INSTAGRAM_MAX_TEXT_BYTES,
  fetchFacebookComment,
  fetchFacebookPostOwner,
  postFacebookCommentReply,
  postInstagramCommentReply,
  sendFacebookPrivateReply,
  sendInstagramPrivateReply,
  type PublicReplyResult,
  type SendResult,
} from '@/lib/meta/send'
import type { InboundFacebookComment, InboundInstagramComment } from '@/lib/meta/webhook'
import { WHATSAPP_PLACEHOLDER_AR } from '@/lib/meta/whatsapp-notices-ar'
import { errorForLog } from '@/lib/log'

/**
 * COMMENTS ON INSTAGRAM AND ON THE FACEBOOK PAGE (.scratch/messenger-instagram-design.md §2;
 * .scratch/comments-decisions-and-arabic.md, which decides the shape;
 * .scratch/facebook-comments-brief.md for Facebook).
 *
 * ONE COORDINATOR, ONE PLATFORM OBJECT EACH (decided 2026-11-09). The order
 * and every rule below are the coordinator's, the same on both platforms;
 * what differs is in each platform's object and nowhere else: how a comment
 * is read (Instagram's payload carries the text; Facebook's feed webhook does
 * not, so its text is read with is_hidden in one call), whether it is
 * top-level, whether its post is the clinic's own, whether it is hidden, the
 * two sends, and the transport names on rows. No
 * branch on the platform inside the coordinator: a difference that needs one
 * belongs in the platform object.
 *
 * THE MODEL NEVER WRITES PUBLIC TEXT. Nothing on this path calls it: not to
 * write, not to choose, not to adapt. The public reply is one of the copy
 * owner's fixed strings, picked by code, so none of the public-reply rules
 * (no medical complaint repeated, no name or number asked, no booking, no
 * price, no doctor named) can be broken: there is no way to write anything
 * new in public. The checks below (no digits, a length cap) are kept anyway:
 * a guarantee and a check that agree are how we find out when one is wrong.
 * The only other public text is what a manager types in the comments tab
 * (src/lib/actions/comments.ts): written by a person, posted by their click.
 * Hiding and deleting are theirs alone too; nothing here does either.
 *
 * THE ORDER, while the client's switch is on:
 *   1. CLAIM the comment id (meta_comment_replies), before anything acts. A
 *      retry, a boosted post's duplicate, the same comment twice: the claim
 *      exists and nothing happens. A duplicate public reply is the failure
 *      the whole page can read.
 *   2. Is it ours? Our own public replies come back as comments. Known by
 *      the ids we recorded, by being exactly one of our strings, or by being
 *      the account's own: never answered.
 *   3. The comment goes into the person's comment thread (conversations,
 *      thread 'comments'), which holds public comments and our public
 *      replies and nothing else.
 *   4. The PRIVATE reply first: the opener, sent as a private reply to the
 *      comment. On success its DM conversation (thread 'dm', keyed by the
 *      Instagram-scoped id Meta answers with) gets the opener as its first
 *      row, and the thread is an ordinary conversation from there.
 *   5. Then the PUBLIC reply: set A ("we've messaged you") only if the
 *      private reply went; the invite (set B) if it did not. A public promise
 *      of a message never sent is a lie the whole page can read.
 *   6. A public reply that fails is logged and left. Attempted once, never
 *      retried (a retry could post it twice).
 *
 * Not answered, by rule (decided 2026-11-04), and stored all the same, with
 * the reason recorded:
 *   - a reply inside a comment thread (the platform says how it knows: on
 *     Instagram parent_id is set; on Facebook parent_id is not the post);
 *   - a comment on a post that is not the clinic's own (Facebook: a Page's
 *     feed carries other people's posts; decided 2026-11-06; on Instagram the
 *     media's `owner` must be the account, 2026-12-10), or whose author could
 *     not be read: unknown is never ours;
 *   - a hidden comment (Facebook, decided 2026-11-09): the clinic's
 *     moderation, its own or its Page's filters, is never overridden; no
 *     warm private message to someone hidden for being offensive. Hiding is
 *     from the public, not from the clinic, so it is stored. A comment whose
 *     hidden state could not be read is not answered either;
 *   - PRIVATE: a commenter whose earlier comment already opened a DM. No
 *     second opener, ever: the DM is open, that is where the conversation is;
 *   - PUBLIC: ONE PUBLIC REPLY PER PERSON PER POST, EVER. Their first comment
 *     on a post gets one; every later comment by them on that post gets none.
 *     Four public replies to one person under one post read as a machine,
 *     and the fourth adds nothing. Silence is the better behaviour.
 * A person with a DM already open who comments on ANOTHER post gets that
 * post's one public reply, and no opener: the INVITE, not set A.
 *
 * SET A ONLY IF A PRIVATE MESSAGE WAS SENT FOR THIS COMMENT (2026-11-09).
 * Set A says, in public, that we messaged this person ("كلّمناك في الخاص").
 * Until this date it was also posted when an earlier comment had opened the
 * DM and nothing was sent for this one: the person opened their messages,
 * found nothing new, and the clinic's page had said something untrue under
 * its name. A reader takes it to be about this comment, so it is posted only
 * when this comment's private reply went; otherwise the invite.
 *
 * NEVER LOGGED: the comment's text, the commenter's id, username or name,
 * the opener. Logged: the channel, the comment id, the decision, the states,
 * and whether the private reply's recipient id equals the comment's author
 * id (a boolean: the identity question, answered one comment at a time,
 * without an id in the log, on both platforms).
 */

const SOURCE = 'webhook/meta'
/** The webhook has answered Meta before this runs, so nobody waits on it: longer than the comments tab's 3s */
const OWNERSHIP_READ_TIMEOUT_MS = 10_000
const OWNERSHIP_RETRY_PAUSE_MS = 2_000
/** A public reply longer than this is not one of ours: refuse it */
const PUBLIC_MAX_CHARS = 300
const DIGITS = /[0-9٠-٩۰-۹]/
const OUR_PUBLIC_STRINGS = new Set<string>([...COMMENT_PUBLIC_SENT_AR, COMMENT_PUBLIC_INVITE_AR])
/** How much of the public comment the DM keeps as context for the bot */
const COMMENT_CONTEXT_CHARS = 1000

type SkipReason = 'own_reply' | 'own_text' | 'own_account' | 'reply_in_thread' | 'not_own_post' | 'post_unchecked' | 'hidden' | 'hidden_unchecked'

export type CommentDisposition =
  /** The channel, client or organization is off: nothing stored */
  | { kind: 'inactive' }
  /** The channel's comment replies are switched off: nothing stored, nothing claimed */
  | { kind: 'switched_off' }
  /** Already claimed: a retry or a duplicate notification. Nothing done */
  | { kind: 'duplicate' }
  | { kind: 'skipped'; reason: SkipReason }
  | {
      kind: 'replied'
      privateReply: SendResult['kind'] | 'already_opened'
      publicReply: PublicReplyResult['kind'] | 'refused_by_check' | 'already_replied_on_post'
      variant: string | null
    }

/** A comment as the coordinator reads it, from either platform */
export type InboundComment = {
  /** The account the comment is on (the Instagram account, or the Page): the channel's external_id */
  accountId: string
  commentId: string
  /** The post (Instagram's media) it is under: the once-per-post key */
  postId: string | null
  /** Not a reply inside another comment's thread, by the platform's own test */
  topLevel: boolean
  /** The commenter: their id on this channel, and the name to show (an Instagram username, a Facebook display name) */
  from: { id: string; name?: string }
  text?: string
  /** What is stored on the comment's row about where it sits: each platform's own ids */
  context: Record<string, string | null>
}

type Args = { supabase: SupabaseClient; channelId: string; commentId: string; body: string }

/** What one platform does that the other does not */
type CommentPlatform = {
  /** On the comment thread's rows */
  commentTransport: 'instagram' | 'facebook'
  /** The DM the private reply opens: its transport, on the opener's send record */
  dmTransport: 'instagram' | 'messenger'
  /** Whether the post is the clinic's own: true, false, or null when it cannot be known */
  onOwnPost(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment): Promise<boolean | null>
  /**
   * The comment as the platform reads it, before it is stored: its text (the
   * payload's, or read from the platform when the payload has none) and
   * whether it is hidden (true, false, or null when that cannot be known).
   * A read that fails leaves the text as the payload had it and hidden null:
   * the comment is still stored, and not answered.
   */
  read(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment): Promise<{ text?: string; hidden: boolean | null }>
  sendPrivateReply(args: Args): Promise<SendResult>
  postPublicReply(args: Args): Promise<PublicReplyResult>
}

/** Instagram: comments arrive with their text; the media's owner is checked; hiding is not read before answering */
const INSTAGRAM: CommentPlatform = {
  commentTransport: 'instagram',
  dmTransport: 'instagram',
  onOwnPost: instagramMediaIsOwn,
  read: async (_supabase, _channel, comment) => ({ ...(comment.text !== undefined ? { text: comment.text } : {}), hidden: false }),
  sendPrivateReply: sendInstagramPrivateReply,
  postPublicReply: postInstagramCommentReply,
}

const FACEBOOK: CommentPlatform = {
  commentTransport: 'facebook',
  dmTransport: 'messenger',
  onOwnPost: facebookPostIsOwn,
  // The feed webhook carries no comment text (seen live): it is read here, with is_hidden, in one call
  read: async (supabase, channel, comment) => {
    const read = await fetchFacebookComment({ supabase, channelId: channel.id, commentId: comment.commentId })
    const text = read.message ?? comment.text
    return { ...(text !== undefined ? { text } : {}), hidden: read.hidden }
  },
  sendPrivateReply: sendFacebookPrivateReply,
  postPublicReply: postFacebookCommentReply,
}

/** An Instagram comment, as the coordinator reads it. A reply inside a thread has a parent_id */
export function fromInstagram(comment: InboundInstagramComment): InboundComment {
  return {
    accountId: comment.accountId,
    commentId: comment.commentId,
    postId: comment.mediaId ?? null,
    topLevel: !comment.parentId,
    from: { id: comment.from.id, ...(comment.from.username ? { name: comment.from.username } : {}) },
    ...(comment.text !== undefined ? { text: comment.text } : {}),
    context: { commentId: comment.commentId, mediaId: comment.mediaId ?? null, parentId: comment.parentId ?? null, adId: comment.adId ?? null },
  }
}

/**
 * A Facebook comment, as the coordinator reads it. A top-level comment's
 * parent_id IS ITS POST'S ID: the Instagram test (parent_id present) would
 * skip every comment on the Page. Only a parent that is not the post makes a
 * reply inside a thread.
 */
export function fromFacebook(comment: InboundFacebookComment): InboundComment {
  return {
    accountId: comment.pageId,
    commentId: comment.commentId,
    postId: comment.postId,
    topLevel: !comment.parentId || comment.parentId === comment.postId,
    from: { id: comment.from.id, ...(comment.from.name ? { name: comment.from.name } : {}) },
    ...(comment.text !== undefined ? { text: comment.text } : {}),
    context: { commentId: comment.commentId, postId: comment.postId, parentId: comment.parentId ?? null },
  }
}

export function handleInstagramComment({ supabase, channel, comment }: { supabase: SupabaseClient; channel: InboundChannel; comment: InboundInstagramComment }) {
  return handleComment(supabase, channel, fromInstagram(comment), INSTAGRAM)
}

export function handleFacebookComment({ supabase, channel, comment }: { supabase: SupabaseClient; channel: InboundChannel; comment: InboundFacebookComment }) {
  return handleComment(supabase, channel, fromFacebook(comment), FACEBOOK)
}

/**
 * Is the post the account's own? Silence costs a comment its reply for good
 * (it is claimed, and Meta already has its 200), so an unknown is asked once
 * more. An unknown is never cached, so the second ask reaches Meta again.
 */
async function askOwnPost(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment, platform: CommentPlatform) {
  const ask = () =>
    platform.onOwnPost(supabase, channel, comment).catch((error: unknown) => {
      console.error(`[${SOURCE}] comment ownership check threw`, { channelId: channel.id, commentId: comment.commentId, error: errorForLog(error) })
      return null
    })
  const first = await ask()
  // With no post id there is nothing to ask about, then or now
  if (first !== null || !comment.postId) return first
  console.info(`[${SOURCE}] comment ownership retry`, { channelId: channel.id, commentId: comment.commentId })
  await new Promise((resolve) => setTimeout(resolve, OWNERSHIP_RETRY_PAUSE_MS))
  return ask()
}

/** The opener with the clinic's name; with none, " في {{clinic}}" is dropped whole (the owner's rule) */
export function openerFor(clinicName: string | null | undefined) {
  const name = clinicName?.trim()
  return name ? COMMENT_PRIVATE_OPENER_AR.replace('{{clinic}}', name) : COMMENT_PRIVATE_OPENER_AR.replace(' في {{clinic}}', '')
}

/** The public reply's checks: a guarantee (fixed strings) and a check that must agree with it. The byte cap is the stricter platform's */
function passesPublicChecks(text: string) {
  return OUR_PUBLIC_STRINGS.has(text) && !DIGITS.test(text) && [...text].length <= PUBLIC_MAX_CHARS && Buffer.byteLength(text, 'utf8') <= INSTAGRAM_MAX_TEXT_BYTES
}

async function handleComment(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment, platform: CommentPlatform): Promise<CommentDisposition> {
  if (!isLive(channel)) return { kind: 'inactive' }
  if (channel.comment_replies_enabled !== true) return { kind: 'switched_off' }

  // 1. THE CLAIM, before anything acts
  if (!(await claim(supabase, comment.commentId, channel.id))) {
    console.info(`[${SOURCE}] comment duplicate`, { channelId: channel.id, commentId: comment.commentId })
    return { kind: 'duplicate' }
  }

  // 2. Ours? Recorded ids first; then our own strings; then the account itself
  const own = await ownReason(supabase, comment)
  if (own) return skip(supabase, channel, comment, own)

  // 3. Read as the platform has it (its text, whether it is hidden), then into the person's
  // comment thread: public comments and our public replies only. A read that failed still stores
  const read = await platform.read(supabase, channel, comment)
  const threadId = await commentThreadFor(supabase, channel, comment)
  const { data: stored, error: storeError } = await supabase
    .from('messages')
    .insert({
      conversation_id: threadId,
      role: 'user',
      content: read.text?.trim() || WHATSAPP_PLACEHOLDER_AR.unsupported,
      metadata: { transport: platform.commentTransport, comment: comment.context },
    })
    .select('id, metadata')
    .single<{ id: string; metadata: Record<string, unknown> }>()
  if (storeError) throw storeError

  // Stored all the same, and not answered: a reply in a thread, a post not the clinic's, a hidden comment
  if (!comment.topLevel) return skip(supabase, channel, comment, 'reply_in_thread')
  const ownPost = await askOwnPost(supabase, channel, comment, platform)
  if (ownPost !== true) return skip(supabase, channel, comment, ownPost === false ? 'not_own_post' : 'post_unchecked')
  if (read.hidden !== false) return skip(supabase, channel, comment, read.hidden === true ? 'hidden' : 'hidden_unchecked')

  // 4. THE PRIVATE REPLY FIRST, unless an earlier comment of theirs already opened a DM
  let privateReply: SendResult['kind'] | 'already_opened'
  if (await alreadyOpened(supabase, threadId, stored.id)) {
    privateReply = 'already_opened'
    await record(supabase, comment.commentId, { decision: 'reply', private_state: 'skipped:already_opened' })
  } else {
    await record(supabase, comment.commentId, { decision: 'reply', private_state: 'sending' })
    const opener = openerFor(channel.clients?.name)
    const result = await platform.sendPrivateReply({ supabase, channelId: channel.id, commentId: comment.commentId, body: opener })
    privateReply = result.kind
    if (result.kind === 'sent') {
      const dmConversationId = await openDm(supabase, channel, result, opener, comment, platform, read.text)
      await record(supabase, comment.commentId, { private_state: 'sent', private_message_id: result.messageId, dm_conversation_id: dmConversationId })
      console.info(`[${SOURCE}] comment private reply sent`, {
        channelId: channel.id,
        commentId: comment.commentId,
        dmConversationId,
        // The identity question, as a boolean: is the commenter's id the id their DM carries?
        recipientIsCommenter: result.recipientId == null ? null : result.recipientId === comment.from.id,
      })
    } else {
      await record(supabase, comment.commentId, { private_state: `failed:${result.kind}` })
    }
  }
  // The comment row says what its private reply did: how a later comment of theirs knows a DM is open.
  // Read again first: a manager may have hidden or deleted it meanwhile, and that is on the same metadata
  const { data: current } = await supabase.from('messages').select('metadata').eq('id', stored.id).maybeSingle<{ metadata: Record<string, unknown> }>()
  await supabase
    .from('messages')
    .update({ metadata: { ...(current?.metadata ?? stored.metadata), privateReply } })
    .eq('id', stored.id)

  // 5. THE PUBLIC REPLY, one per person per post, ever: set A only if a private message was sent
  // for THIS comment; the invite otherwise (an earlier comment's opener is not this one's reply)
  if (await alreadyRepliedOnPost(supabase, threadId, comment.postId)) {
    await record(supabase, comment.commentId, { public_state: 'skipped:already_replied_on_post', completed_at: new Date().toISOString() })
    console.info(`[${SOURCE}] comment answered`, { channelId: channel.id, commentId: comment.commentId, privateReply, publicReply: 'already_replied_on_post' })
    return { kind: 'replied', privateReply, publicReply: 'already_replied_on_post', variant: null }
  }
  const variant = privateReply === 'sent' ? `sent_${randomInt(COMMENT_PUBLIC_SENT_AR.length) + 1}` : 'invite'
  const text = variant === 'invite' ? COMMENT_PUBLIC_INVITE_AR : COMMENT_PUBLIC_SENT_AR[Number(variant.slice(5)) - 1]
  if (!passesPublicChecks(text)) {
    // Cannot happen with the fixed strings; if it does, one of the two is wrong, and nothing is posted
    await record(supabase, comment.commentId, { public_variant: variant, public_state: 'refused_by_check', completed_at: new Date().toISOString() })
    console.error(`[${SOURCE}] a public reply failed its own checks: not posted`, { channelId: channel.id, commentId: comment.commentId, variant })
    return { kind: 'replied', privateReply, publicReply: 'refused_by_check', variant }
  }
  await record(supabase, comment.commentId, { public_variant: variant, public_state: 'posting' })
  const posted = await platform.postPublicReply({ supabase, channelId: channel.id, commentId: comment.commentId, body: text })
  if (posted.kind === 'posted') {
    await record(supabase, comment.commentId, { public_state: 'posted', public_comment_id: posted.commentId, completed_at: new Date().toISOString() })
    const { error } = await supabase.from('messages').insert({
      conversation_id: threadId,
      role: 'assistant',
      content: text,
      metadata: { transport: platform.commentTransport, commentReply: { commentId: comment.commentId, postId: comment.postId, replyId: posted.commentId, variant, privateReply } },
    })
    if (error) console.error(`[${SOURCE}] storing the public reply failed`, { channelId: channel.id, commentId: comment.commentId, error: errorForLog(error) })
  } else {
    // 6. Logged and left: the private reply, which matters more, already went
    await record(supabase, comment.commentId, { public_state: `failed:${posted.kind}`, completed_at: new Date().toISOString() })
  }
  console.info(`[${SOURCE}] comment answered`, { channelId: channel.id, commentId: comment.commentId, privateReply, publicReply: posted.kind, variant })
  return { kind: 'replied', privateReply, publicReply: posted.kind, variant }
}

/** Not answered: the reason recorded and logged, the claim closed */
async function skip(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment, reason: SkipReason): Promise<CommentDisposition> {
  await record(supabase, comment.commentId, { decision: reason, completed_at: new Date().toISOString() })
  console.info(`[${SOURCE}] comment skipped`, { channelId: channel.id, commentId: comment.commentId, reason })
  return { kind: 'skipped', reason }
}

/**
 * Whether the comment's post is the clinic's own. Read once per post and kept
 * (meta_post_authors): a post's author never changes. Only a definite answer
 * is kept; one that could not be read is asked again next time.
 */
async function postIsOwn(supabase: SupabaseClient, channelId: string, postId: string, ask: () => Promise<boolean | null>): Promise<boolean | null> {
  const { data: cached, error } = await supabase.from('meta_post_authors').select('page_owned').eq('post_id', postId).eq('channel_id', channelId).maybeSingle<{ page_owned: boolean }>()
  if (error) throw error
  if (cached) return cached.page_owned
  const owned = await ask()
  if (owned === null) return null
  const { error: cacheError } = await supabase.from('meta_post_authors').upsert({ post_id: postId, channel_id: channelId, page_owned: owned }, { onConflict: 'post_id' })
  if (cacheError) console.error(`[${SOURCE}] caching the post's author failed`, { channelId, error: errorForLog(cacheError) })
  return owned
}

/** Facebook: the post's author is the Page. The comments tab asks through this too */
export function facebookPostOwnership(supabase: SupabaseClient, { channelId, pageId, postId, deadline }: { channelId: string; pageId: string; postId: string; deadline?: AbortSignal }) {
  return postIsOwn(supabase, channelId, postId, async () => {
    const owner = await fetchFacebookPostOwner({ supabase, channelId, pageId, postId, deadline })
    return owner === null ? null : owner === 'page'
  })
}

async function facebookPostIsOwn(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment): Promise<boolean | null> {
  if (!comment.postId) return null
  return facebookPostOwnership(supabase, { channelId: channel.id, pageId: comment.accountId, postId: comment.postId })
}

/** Instagram: the media's `owner` is the account (src/lib/meta/instagram-moderation.ts) */
async function instagramMediaIsOwn(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment): Promise<boolean | null> {
  const { postId } = comment
  if (!postId) return null
  return postIsOwn(supabase, channel.id, postId, async () => {
    const { ownership } = await (await instagramReader(supabase, channel.id, undefined, OWNERSHIP_READ_TIMEOUT_MS)).media(postId)
    return ownership === null ? null : ownership === 'own'
  })
}

/** The claim: inserted once, or not at all. Whether a row was inserted decides */
async function claim(supabase: SupabaseClient, commentId: string, channelId: string) {
  const { data, error } = await supabase
    .from('meta_comment_replies')
    .upsert({ comment_id: commentId, channel_id: channelId }, { onConflict: 'comment_id', ignoreDuplicates: true })
    .select('comment_id')
    .returns<{ comment_id: string }[]>()
  if (error) throw error
  return data.length > 0
}

async function record(supabase: SupabaseClient, commentId: string, fields: Record<string, unknown>) {
  const { error } = await supabase.from('meta_comment_replies').update(fields).eq('comment_id', commentId)
  if (error) console.error(`[${SOURCE}] recording the comment's state failed`, { commentId, fields: Object.keys(fields), error: errorForLog(error) })
}

/**
 * Whether the comment is ours. Recorded ids decide, as for Messenger echoes;
 * our reply can come back before its id is recorded, so a comment that is
 * exactly one of our public strings is ours too; and a comment by the account
 * itself (a person at the clinic, or the Page) is never answered by the bot.
 */
async function ownReason(supabase: SupabaseClient, comment: InboundComment): Promise<'own_reply' | 'own_text' | 'own_account' | null> {
  const { data, error } = await supabase.from('meta_comment_replies').select('comment_id').eq('public_comment_id', comment.commentId).limit(1)
  if (error) throw error
  if (data.length > 0) return 'own_reply'
  if (comment.text !== undefined && OUR_PUBLIC_STRINGS.has(comment.text.trim())) return 'own_text'
  if (comment.from.id === comment.accountId) return 'own_account'
  return null
}

/** The person's comment thread on this channel: (channel, commenter id, 'comments'), never the DM */
async function commentThreadFor(supabase: SupabaseClient, channel: InboundChannel, comment: InboundComment) {
  const find = async () => {
    const { data, error } = await supabase
      .from('conversations')
      .select('id')
      .eq('channel_id', channel.id)
      .eq('contact_identifier', comment.from.id)
      .eq('thread', 'comments')
      .maybeSingle<{ id: string }>()
    if (error) throw error
    return data?.id ?? null
  }
  const existing = await find()
  if (existing) return existing
  const { data: created, error: insertError } = await supabase
    .from('conversations')
    .insert({
      client_id: channel.client_id,
      channel_id: channel.id,
      contact_identifier: comment.from.id,
      contact_name: comment.from.name?.slice(0, 100) || null,
      thread: 'comments',
      status: 'new',
      // The bot never answers inside a comment thread: only the fixed public strings are posted there
      auto_reply_enabled: false,
    })
    .select('id')
    .single<{ id: string }>()
  if (insertError) {
    // Two comments from one person at once: the other one opened the thread first (20261114100000)
    if (insertError.code === '23505') {
      const winner = await find()
      if (winner) return winner
    }
    throw insertError
  }
  return created.id
}

/** Whether an earlier comment in this thread already had its private reply sent */
async function alreadyOpened(supabase: SupabaseClient, threadId: string, currentRowId: string) {
  const { data, error } = await supabase
    .from('messages')
    .select('id, metadata')
    .eq('conversation_id', threadId)
    .eq('role', 'user')
    .returns<{ id: string; metadata: { privateReply?: string } | null }[]>()
  if (error) throw error
  return data.some((row) => row.id !== currentRowId && row.metadata?.privateReply === 'sent')
}

/**
 * Whether we already posted a public reply to this person under this post:
 * one per person per post, ever. Read from the person's comment thread, where
 * every public reply we posted is a row carrying the post's id (postId; rows
 * written before 2026-11-09 carry it as Instagram's mediaId). A public reply
 * that failed is not a reply, so it does not count.
 */
async function alreadyRepliedOnPost(supabase: SupabaseClient, threadId: string, postId: string | null) {
  const { data, error } = await supabase
    .from('messages')
    .select('metadata')
    .eq('conversation_id', threadId)
    .eq('role', 'assistant')
    .returns<{ metadata: { commentReply?: { postId?: string | null; mediaId?: string | null } } | null }[]>()
  if (error) throw error
  return data.some((row) => {
    const reply = row.metadata?.commentReply
    return reply !== undefined && (reply.postId ?? reply.mediaId ?? null) === postId
  })
}

/**
 * The DM the private reply opened: keyed by the id Meta answered with (never
 * the comment's author id assumed to be the same), in thread 'dm', named
 * after the commenter, with the opener as its row. It may carry the
 * originating comment's id and text as context (so the bot, once they write
 * back, knows what they asked in public: decided 2026-11-09); never the
 * private side's history on the public one. On Facebook it is the person's
 * Messenger conversation.
 */
async function openDm(
  supabase: SupabaseClient,
  channel: InboundChannel,
  result: Extract<SendResult, { kind: 'sent' }>,
  opener: string,
  comment: InboundComment,
  platform: CommentPlatform,
  /** What they wrote publicly, as read: kept on the opener so the bot knows what was asked (public to private only) */
  commentText: string | undefined
) {
  const { commentId } = comment
  if (!result.recipientId) {
    console.error(`[${SOURCE}] a private reply went without a recipient id: its DM is not opened here`, { channelId: channel.id, commentId })
    return null
  }
  // Named after the commenter, as their comment thread is: one patient must not read as
  // "@username" in one row and "visitor 87…" in the next (seen live, 2026-11-08)
  const name = comment.from.name?.trim().slice(0, 100) || undefined
  const { conversationId } = await conversationFor(supabase, channel, result.recipientId, name)
  if (name) {
    // A DM they opened before commenting has no name yet: it takes this one, and never replaces one
    const { error: nameError } = await supabase.from('conversations').update({ contact_name: name }).eq('id', conversationId).is('contact_name', null)
    if (nameError) console.error(`[${SOURCE}] naming the DM failed`, { channelId: channel.id, conversationId, error: errorForLog(nameError) })
  }
  const { error } = await supabase.from('messages').insert({
    conversation_id: conversationId,
    role: 'assistant',
    content: opener,
    metadata: {
      transport: platform.dmTransport,
      origin: { commentId, ...(commentText?.trim() ? { commentText: commentText.trim().slice(0, COMMENT_CONTEXT_CHARS) } : {}) },
      send: { transport: platform.dmTransport, state: 'sent', messageId: result.messageId },
    },
  })
  if (error) console.error(`[${SOURCE}] storing the opener failed`, { channelId: channel.id, conversationId, error: errorForLog(error) })
  return conversationId
}
