import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ContactState } from '@/lib/ai/contact'
import { loadBotSettings } from '@/lib/ai/bot'
import { conversationStore, insertBotReply, replyToMessage, type ReplyOutcome, type ReplyStore } from '@/lib/ai/reply'
import { readVoiceNote } from '@/lib/meta/voice'
import { maxDelayMs, replyDelay, showTyping, sleep } from '@/lib/meta/typing'
import { fallbackKind, fallbackText, imageReplyText, FALLBACK_WINDOW_MS, type FallbackKind, type ImageReplyKind } from '@/lib/meta/attachment-fallback'
import { readCustomerImage } from '@/lib/meta/image'
import { MAX_IMAGE_READS_PER_HOUR } from '@/lib/ai/image-read'
import { recordResult, type RowMetadata } from '@/lib/meta/delivery'
import { fetchInstagramUsername, sendInstagramText, sendMessengerText, sendWhatsAppText, type SendResult } from '@/lib/meta/send'
import type { InboundMedia, InboundMessengerEvent, InboundWhatsAppMessage } from '@/lib/meta/webhook'
import {
  AUDIO_TOO_LONG_AR,
  MEDIA_FETCH_FAILED_AR,
  TRANSCRIPTION_FAILED_AR,
  WHATSAPP_HANDOFF_AR,
  WHATSAPP_PLACEHOLDER_AR,
  WHATSAPP_UNAVAILABLE_AR,
} from '@/lib/meta/whatsapp-notices-ar'
import { normalizePhone } from '@/lib/phone'
import { errorForLog } from '@/lib/log'

/**
 * WHATSAPP AND MESSENGER ARE TRANSPORTS FOR THE PIPELINE WE HAVE
 * (.scratch/whatsapp-send-design.md §0, §5; .scratch/messenger-instagram-design.md
 * §0). An inbound text message is given the same treatment a widget message
 * gets: the conversation is found or opened for the sender, the message is
 * stored, replyToMessage() does everything the website does, and the outcome
 * goes back out through the transport's send. Nothing here holds a
 * conversation, writes a lead or decides a booking: that is the pipeline's,
 * and it is one function for every transport. The two transports share every
 * rule below; what differs is the send, what the sender's id is (a number on
 * WhatsApp, a PSID on Messenger), and what is known before the first word.
 *
 * What differs from the website is what the transport knows and what it can
 * show. On WhatsApp the sender's number arrives with the delivery, so it
 * enters the pipeline as the known contact: told to the model as on record,
 * written onto the lead when one opens, never asked for. Messenger carries no
 * number, so nothing is known. And there is no widget to show a notice, so
 * where the website delivers no text the clinic speaks:
 *
 *   - handoff: a person has the conversation. The notice goes out only while
 *     no person has spoken since: once a human agent's message exists, the
 *     customer knows a person is there and the notice has nothing left to
 *     say. Never twice (a customer who writes three times while waiting
 *     must not be told three times).
 *   - unavailable: the service could not answer. Never sent back-to-back:
 *     not if the last outbound message is already this notice. A broken
 *     system that says so once is honest; three times looks broken twice.
 *
 * The notices and placeholders are the WhatsApp strings on both transports
 * (none of them names WhatsApp): one copy, so a fix cannot land in one and
 * not the other.
 *
 * A message that is not text (a voice note, above all: a large share of
 * people message a business that way) is stored as a placeholder saying
 * what arrived, so the conversation shows it and an agent can tell. It gets
 * one reply in the bot's voice saying text only, once per run (not for a
 * second voice note in a row), and none while a person has the
 * conversation: they can listen. A reaction is stored the same way and
 * never answered: it never enters the pipeline, so nothing can take a
 * thumbs-up for a confirmation.
 *
 * Every notice is written to the conversation as a message, because it
 * reached a customer's phone: an agent opening the conversation sees what the
 * customer was told. The unavailable text is ours, not the client's
 * settings, because settings failing to load is one of the ways here. And a
 * reply that was stored but not sent is marked on its row (metadata.delivery):
 * an answer the customer never received must not read in the dashboard as one
 * they did.
 *
 * EVERY OUTBOUND ROW RECORDS ITS SEND (metadata.send): 'sending' is written
 * with the row, before the send is attempted; 'sent' with the outbound
 * message id once Meta answers; 'failed' if it did not go. On Messenger this
 * is what tells our replies from a person's: Meta echoes every message the
 * Page sends, ours and those a person at the clinic types in the Page inbox,
 * and the echo can arrive before the send's own answer. See handleEcho.
 *
 * NEVER LOGGED: the text, the sender's number or PSID, the profile name.
 * Logged: the channel id, the conversation id, the message id, the outcome
 * and send kinds.
 */

const SOURCE = 'webhook/meta'

export type InboundChannel = {
  id: string
  client_id: string
  is_active: boolean
  /** Comment replies in the clinic's name: off unless switched on for this channel (20261119100000) */
  comment_replies_enabled?: boolean
  clients: {
    name: string
    industry: string | null
    description: string | null
    status: string
    organizations: { is_active: boolean } | null
  } | null
}

/** A disabled channel, client or organization: the message is not stored and nothing is answered, as on the website (403) */
export function isLive(channel: InboundChannel) {
  return channel.is_active && channel.clients?.status === 'active' && channel.clients.organizations?.is_active === true
}

/** What went out: a send's result, nothing (no text to send, or the notice had been told), or the notice already said */
type Sent = SendResult['kind'] | 'none' | 'already_told'

/**
 * How far a handler got with one message, for the caller's catch: `touched` is
 * set just before the first write to the conversation's messages (and so
 * before anything is sent). A handler that threw with it still false stored
 * nothing and sent nothing for that message id, and its claim can be released
 * (app/api/webhook/meta/route.ts); once true, the claim stays, so a redelivery
 * can never produce a second reply.
 */
export type HandlerProgress = { touched: boolean }

export type InboundDisposition =
  | { kind: 'inactive' }
  /** A reaction: stored so an agent sees it, never answered */
  | { kind: 'reaction'; conversationId: string }
  | { kind: 'not_text'; type: string; conversationId: string; send: Sent }
  | { kind: 'answered'; conversationId: string; outcome: ReplyOutcome['kind']; send: Sent }
  /** Messenger or Instagram: the echo of a message we sent */
  | { kind: 'echo_ours'; conversationId: string }
  /** Messenger or Instagram: a person at the clinic answered from the Page inbox or the Instagram app; stored as theirs, and the bot stands down */
  | { kind: 'echo_agent'; conversationId: string }
  /** Instagram: a story mention, out of this build (.scratch/agent-reply-decisions.md §3.5): claimed, not stored, not answered */
  | { kind: 'story_mention' }

type Transport = {
  name: 'whatsapp' | 'messenger' | 'instagram'
  send(args: { supabase: SupabaseClient; channelId: string; to: string; body: string }): Promise<SendResult>
}

const WHATSAPP: Transport = { name: 'whatsapp', send: sendWhatsAppText }
const MESSENGER: Transport = { name: 'messenger', send: sendMessengerText }
const INSTAGRAM: Transport = { name: 'instagram', send: sendInstagramText }

/** What a transport hands the shared handler: the sender, what arrived, and what is known of them */
type Inbound = {
  messageId: string
  /** The sender as the transport identifies them: the conversation's contact_identifier and where replies go */
  from: string
  /** text, reaction, or the kind of attachment (the transport's own word for it) */
  type: string
  text?: string
  /** A reaction, as stored in metadata: never content the model reads */
  reaction?: Record<string, unknown> | null
  /** An audio or image: where to fetch it from. Never logged */
  media?: InboundMedia
  profileName?: string
  knownContact: Pick<ContactState, 'phone'> | null
}

/** Both transports' words for what arrived, as the placeholder names them */
function placeholderFor(type: string): keyof typeof WHATSAPP_PLACEHOLDER_AR {
  if (type === 'audio') return 'voice'
  if (type === 'image' || type === 'sticker') return 'image'
  // A clip is something to watch, not a file to open
  if (type === 'video') return 'video'
  if (type === 'document' || type === 'file') return 'file'
  // Instagram's names for a shared post and a shared reel (Meta's documented
  // types, not all seen live yet: anything else stays 'unsupported')
  if (type === 'share' || type === 'ig_post') return 'share'
  if (type === 'ig_reel' || type === 'reel') return 'reel'
  return 'unsupported'
}

export function handleInboundWhatsAppMessage({
  supabase,
  channel,
  message,
  progress,
}: {
  /** The service-role client: the webhook runs as nobody */
  supabase: SupabaseClient
  channel: InboundChannel
  message: InboundWhatsAppMessage
  progress?: HandlerProgress
}): Promise<InboundDisposition> {
  return handleInbound(supabase, channel, WHATSAPP, progress, {
    messageId: message.messageId,
    from: message.from,
    type: message.type,
    ...(message.text !== undefined ? { text: message.text } : {}),
    ...(message.type === 'reaction' ? { reaction: message.reaction ?? null } : {}),
    ...(message.media ? { media: message.media } : {}),
    ...(message.profileName ? { profileName: message.profileName } : {}),
    // What the transport knows before the first word (the design's §6)
    knownContact: { phone: normalizePhone(`+${message.from}`) },
  })
}

/**
 * AN INSTAGRAM DIRECT MESSAGE: the same pipeline as WhatsApp and Messenger.
 * No welcome message: a cold DM opens the person's conversation and is
 * answered, exactly as a cold WhatsApp message is. A DM after the comment
 * opener lands in the conversation the opener opened (the same key: the
 * commenter's id is the id their DM carries).
 *
 * ECHOES: OURS OR A PERSON'S AT THE CLINIC, BY WHAT WE RECORDED, as on
 * Messenger (handleEcho), and by the text sent moments before. They arrive on this webhook
 * (the review clinic's log, 2026-11-08), our own opener among them, and the
 * id our send records was checked there to be the echo's mid. Ours is
 * ignored; anything else is a person answering from the Instagram app: it is
 * stored as theirs and the bot stands down.
 *
 * Story mentions are out of this build (§3.5): claimed, logged, left.
 *
 * THE NAME. A conversation that has no name takes the username from the
 * person's comment thread on this channel; with none, the profile is fetched
 * once, when the conversation is opened. If that fails, the inbox's
 * "visitor" plus the id stays.
 */
export async function handleInboundInstagramEvent({
  supabase,
  channel,
  event,
  progress,
}: {
  supabase: SupabaseClient
  channel: InboundChannel
  event: InboundMessengerEvent
  progress?: HandlerProgress
}): Promise<InboundDisposition> {
  if (!isLive(channel)) return { kind: 'inactive' }
  if (event.kind === 'echo') {
    // Ours or a person's at the clinic (handleEcho). The id our send records was the
    // echo's mid on the review clinic's log, for the comment opener only (2026-11-08)
    const profileName = await nameInstagramConversation(supabase, channel, event.to)
    return handleEcho(supabase, channel, event, INSTAGRAM, progress, profileName ?? undefined)
  }
  if (event.kind === 'message' && event.type === 'story_mention') {
    console.info(`[${SOURCE}] instagram story mention left`, { channelId: channel.id, messageId: event.messageId, hasText: Boolean(event.text?.trim()) })
    return { kind: 'story_mention' }
  }
  const profileName = await nameInstagramConversation(supabase, channel, event.from)
  if (event.kind === 'reaction') {
    return handleInbound(supabase, channel, INSTAGRAM, progress, { messageId: event.claimId, from: event.from, type: 'reaction', reaction: event.reaction, knownContact: null, ...(profileName ? { profileName } : {}) })
  }
  return handleInbound(supabase, channel, INSTAGRAM, progress, {
    messageId: event.messageId,
    from: event.from,
    type: event.type,
    ...(event.text !== undefined ? { text: event.text } : {}),
    ...(event.media ? { media: event.media } : {}),
    ...(profileName ? { profileName } : {}),
    knownContact: null,
  })
}

/**
 * The name for the person's DM conversation, read before it is found or
 * opened. An existing conversation with a name keeps it. One without a name
 * takes the comment thread's username now (filled in here); a conversation
 * about to be opened takes the comment thread's, or else the fetched
 * profile's (returned, for conversationFor to write). Never overwrites a name.
 */
async function nameInstagramConversation(supabase: SupabaseClient, channel: InboundChannel, igsid: string): Promise<string | null> {
  const { data: rows, error } = await supabase
    .from('conversations')
    .select('id, thread, contact_name')
    .eq('channel_id', channel.id)
    .eq('contact_identifier', igsid)
    .returns<{ id: string; thread: string; contact_name: string | null }[]>()
  if (error) throw error
  const dm = rows.find((r) => r.thread === 'dm')
  if (dm?.contact_name) return null
  const fromComments = rows.find((r) => r.thread === 'comments')?.contact_name?.trim() || null
  if (dm) {
    if (fromComments) {
      const { error: updateError } = await supabase.from('conversations').update({ contact_name: fromComments.slice(0, 100) }).eq('id', dm.id).is('contact_name', null)
      if (updateError) console.error(`[${SOURCE}] naming the instagram conversation failed`, { channelId: channel.id, conversationId: dm.id, error: errorForLog(updateError) })
    }
    return null
  }
  return fromComments ?? (await fetchInstagramUsername({ supabase, channelId: channel.id, igsid }))
}

export function handleInboundMessengerEvent({
  supabase,
  channel,
  event,
  progress,
}: {
  supabase: SupabaseClient
  channel: InboundChannel
  event: InboundMessengerEvent
  progress?: HandlerProgress
}): Promise<InboundDisposition> {
  switch (event.kind) {
    case 'echo':
      return handleEcho(supabase, channel, event, MESSENGER, progress)
    case 'reaction':
      return handleInbound(supabase, channel, MESSENGER, progress, { messageId: event.claimId, from: event.from, type: 'reaction', reaction: event.reaction, knownContact: null })
    case 'message':
      return handleInbound(supabase, channel, MESSENGER, progress, {
        messageId: event.messageId,
        from: event.from,
        type: event.type,
        ...(event.text !== undefined ? { text: event.text } : {}),
        ...(event.media ? { media: event.media } : {}),
        knownContact: null,
      })
  }
}

async function handleInbound(supabase: SupabaseClient, channel: InboundChannel, transport: Transport, progress: HandlerProgress | undefined, message: Inbound): Promise<InboundDisposition> {
  if (!isLive(channel)) return { kind: 'inactive' }

  const { conversationId, autoReply } = await conversationFor(supabase, channel, message.from, message.profileName)
  const typeKey = `${transport.name}_type`
  // From here the message is written, then answered: a failure past this line keeps its claim (HandlerProgress)
  if (progress) progress.touched = true

  if (message.type === 'reaction') {
    // A thumbs-up is how many people say yes, so it is stored where an agent
    // sees it. It is never answered and never reaches the pipeline: nothing
    // may read it as a confirmation. The emoji stays in metadata, out of the
    // content the model reads as history.
    const { error } = await supabase
      .from('messages')
      .insert({ conversation_id: conversationId, role: 'user', content: WHATSAPP_PLACEHOLDER_AR.reaction, metadata: { [typeKey]: 'reaction', reaction: message.reaction ?? null } })
    if (error) throw error
    console.info(`[${SOURCE}] reaction`, { channelId: channel.id, conversationId, messageId: message.messageId })
    return { kind: 'reaction', conversationId }
  }

  // ANY TYPED WORDS GO TO THE PIPELINE, whatever they came with: a shared
  // post, a reel, an image with a line under it. A placeholder is for a
  // message with nothing to read, not for one whose attachment we cannot
  // open. (Until 2026-11-08 a Messenger image with typed words dropped the
  // words: a bug, not a choice.)
  const isText = Boolean(message.text?.trim())
  if (!isText) {
    // Stored as what it is, so the conversation shows it arrived
    const { data: placeholder, error } = await supabase
      .from('messages')
      .insert({ conversation_id: conversationId, role: 'user', content: WHATSAPP_PLACEHOLDER_AR[placeholderFor(message.type)], metadata: { [typeKey]: message.type, placeholder: true } })
      .select('id')
      .single<{ id: string }>()
    if (error) throw error
    // A voice note, for a client who has switched voice on: read, and answered as if typed
    const voice = await understandVoice(supabase, channel, transport, message, conversationId, autoReply, placeholder.id)
    if (voice) return voice
    // An image, for a client who has switched images on: read, and handled by what it is. Null: not read, so as before
    const image = await understandImage(supabase, channel, transport, message, conversationId, autoReply, placeholder.id, { [typeKey]: message.type, placeholder: true })
    if (image?.done) return image.done
    if (image?.answer) {
      // The description is on the row by now: the pipeline reads it from there (reply.ts, modelHistory)
      if (image.answer === 'document') await markAttachmentForPerson(supabase, channel, conversationId)
      return answerMessage(supabase, channel, transport, message, conversationId, autoReply, placeholder.id, WHATSAPP_PLACEHOLDER_AR.image, { imageDocument: image.answer === 'document' })
    }
    // A person has the conversation: they can look. Otherwise the fallback, once per ten minutes, and the mark
    const kind = fallbackKind(message.type)
    const send = autoReply && kind ? await attachmentFallback(supabase, channel, transport, conversationId, message.from, kind) : 'none'
    console.info(`[${SOURCE}] not text`, { channelId: channel.id, conversationId, messageId: message.messageId, type: message.type, send })
    return { kind: 'not_text', type: message.type, conversationId, send }
  }
  const text = message.text!.trim().slice(0, 4096)

  const { data: userMessage, error: userMessageError } = await supabase
    .from('messages')
    // What the words came with is kept beside them, out of the content the model reads as history
    .insert({ conversation_id: conversationId, role: 'user', content: text, ...(message.type !== 'text' ? { metadata: { [typeKey]: message.type } } : {}) })
    .select('id')
    .single<{ id: string }>()
  if (userMessageError) throw userMessageError

  // Words that came with an image, for a client who has switched images on: the image is read first, and
  // the words are answered with it in context. Anything it cannot be answered from leaves the words
  // answered as before, with the mark that goes with what the image was
  const image = await understandImage(supabase, channel, transport, message, conversationId, autoReply, userMessage.id, { [typeKey]: message.type }, true)
  if (image?.answer) {
    if (image.answer === 'document') await markAttachmentForPerson(supabase, channel, conversationId)
    return answerMessage(supabase, channel, transport, message, conversationId, autoReply, userMessage.id, text, { imageDocument: image.answer === 'document' })
  }
  // Words that came with something the assistant has not read (an image, a file, a clip): it is told so,
  // and a person is asked to look at what came with them. No fallback text: the words are answered
  if (autoReply && fallbackKind(message.type) && !image?.marked) await markAttachmentForPerson(supabase, channel, conversationId)
  return answerMessage(supabase, channel, transport, message, conversationId, autoReply, userMessage.id, text, { attachmentNotSeen: message.type !== 'text' })
}

/**
 * AN IMAGE FOR A CLIENT WHO HAS SWITCHED IMAGES ON (bot_settings.understand_images,
 * off by default: off, this returns null and nothing here runs, so a client
 * who never touched the switch gets exactly what they got before). The image
 * is fetched, read once and dropped (src/lib/meta/image.ts); what is kept is
 * metadata.image on the message's own row, and what that may hold is decided
 * by the category (src/lib/ai/image-read.ts): a description for a text or
 * screenshot image, and nothing but the category for every other.
 *
 * Only while the bot is the one answering: a person who has the conversation
 * can look at the image themselves, and a read costs. At most six reads per
 * conversation per hour, an attempt that failed included: past it, null.
 *
 * What it returns:
 *   null               not read (switch off, a person has it, not an image, the
 *                      limit) or read and to be handled as before (the strict
 *                      rule, a failure): the caller sends what it always sent
 *   { answer }         the reply model answers: 'described' with the
 *                      description in context, 'document' told only that a
 *                      document arrived (the caller marks it for a person)
 *   { done }           this function spoke: too large, unreadable, or the
 *                      medical acknowledgement (and its mark). Only for an
 *                      image with no words
 *   { marked: true }   words came with a medical image: marked medical_image
 *                      here, and the caller answers the words as before
 */
async function understandImage(
  supabase: SupabaseClient,
  channel: InboundChannel,
  transport: Transport,
  message: Inbound,
  conversationId: string,
  autoReply: boolean,
  rowId: string,
  rowMetadata: Record<string, unknown>,
  withWords = false
): Promise<{ answer?: 'described' | 'document'; done?: InboundDisposition; marked?: true } | null> {
  if (message.type !== 'image' || !message.media || !autoReply) return null
  let enabled = false
  try {
    enabled = (await loadBotSettings(supabase, channel.client_id)).understand_images
  } catch (error) {
    // Unread settings are the behaviour before images were read: off
    console.error(`[${SOURCE}] reading the image switch failed`, { channelId: channel.id, error: errorForLog(error) })
  }
  if (!enabled) return null

  // Six an hour, counted from the rows an attempt left its mark on
  const since = new Date(Date.now() - 3_600_000).toISOString()
  const { count, error: countError } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('role', 'user')
    .gte('created_at', since)
    .not('metadata->image', 'is', null)
  if (countError) {
    console.error(`[${SOURCE}] counting the image reads failed`, { channelId: channel.id, conversationId, error: errorForLog(countError) })
    return null
  }
  if ((count ?? 0) >= MAX_IMAGE_READS_PER_HOUR) {
    console.info(`[${SOURCE}] image not read: the hourly limit`, { channelId: channel.id, conversationId })
    return null
  }

  const read = await readCustomerImage({ supabase, channelId: channel.id, clientId: channel.client_id, conversationId, platform: transport.name, media: message.media })
  // All that is ever kept of the image: on its own row, beside what the row already said
  const image = read.ok ? read.outcome.stored : { read: false, failed: read.kind }
  const { error } = await supabase.from('messages').update({ metadata: { ...rowMetadata, image } }).eq('id', rowId)
  if (error) throw error
  console.info(`[${SOURCE}] image read`, { channelId: channel.id, conversationId, messageId: message.messageId, outcome: read.ok ? read.outcome.action : read.kind })

  const say = async (kind: ImageReplyKind): Promise<InboundDisposition> => {
    const body = imageReplyText(kind, await conversationLanguage(supabase, channel.client_id, conversationId))
    const send = await notice(supabase, transport, channel.id, conversationId, message.from, `image_${kind}`, body)
    return { kind: 'not_text', type: message.type, conversationId, send }
  }

  if (!read.ok) {
    // Too large or unreadable is the customer's to fix: told so, not marked. With words, the words are answered instead
    if (read.kind === 'failed' || withWords) return null
    return { done: await say(read.kind) }
  }
  switch (read.outcome.action) {
    case 'answer':
      return { answer: 'described' }
    case 'document':
      return { answer: 'document' }
    case 'medical':
      await conversationStore({ supabase, clientId: channel.client_id, conversationId, source: SOURCE }).markForPerson('medical_image')
      return withWords ? { marked: true } : { done: await say('medical') }
    case 'fallback':
      return null
  }
}

/**
 * A VOICE NOTE FOR A CLIENT WHO HAS SWITCHED VOICE ON (bot_settings.understand_voice,
 * off by default: off, this returns null and nothing here runs). The audio is
 * transcribed and dropped, never stored; the placeholder row written on arrival
 * becomes the transcript, and the transcript is answered as typed words are,
 * with two differences (src/lib/ai/reply.ts, fromVoice): code saves nothing
 * from it, and the model reads any number, date, day or name back.
 *
 * It is read even while a person has the conversation: the audio is not kept,
 * so the transcript is what staff will have. It is not answered then.
 *
 * When it cannot be read the customer is never met with silence (while the
 * bot is the one answering): each failure has its own reply, sent every time
 * and not deduplicated. A failure of ours or Meta's marks the conversation
 * for a person (media_failed: the attachment is not stored here, so staff
 * look at it in the channel's own app); a voice note the customer must fix,
 * unclear or too long, does not.
 */
async function understandVoice(
  supabase: SupabaseClient,
  channel: InboundChannel,
  transport: Transport,
  message: Inbound,
  conversationId: string,
  autoReply: boolean,
  rowId: string
): Promise<InboundDisposition | null> {
  if (message.type !== 'audio' || !message.media) return null
  let enabled = false
  try {
    enabled = (await loadBotSettings(supabase, channel.client_id)).understand_voice
  } catch (error) {
    // Unread settings are today's behaviour: off
    console.error(`[${SOURCE}] reading the voice switch failed`, { channelId: channel.id, error: errorForLog(error) })
  }
  if (!enabled) return null

  const typeKey = `${transport.name}_type`
  const read = await readVoiceNote({ supabase, channelId: channel.id, clientId: channel.client_id, conversationId, platform: transport.name, media: message.media })

  if (!read.ok) {
    // Kept on the placeholder row, for whoever opens the conversation
    const { error } = await supabase.from('messages').update({ metadata: { [typeKey]: message.type, placeholder: true, voice_failed: read.kind } }).eq('id', rowId)
    if (error) console.error(`[${SOURCE}] noting the failed voice note failed`, { channelId: channel.id, conversationId, error: errorForLog(error) })
    let send: Sent = 'none'
    if (autoReply) {
      if (read.kind === 'fetch_failed') await conversationStore({ supabase, clientId: channel.client_id, conversationId, source: SOURCE }).markForPerson('media_failed')
      const reply =
        read.kind === 'too_long'
            ? (['audio_too_long', AUDIO_TOO_LONG_AR] as const)
            : read.kind === 'unclear'
              ? (['unclear_audio', TRANSCRIPTION_FAILED_AR] as const)
              : (['media_failed', MEDIA_FETCH_FAILED_AR] as const)
      send =
        read.kind === 'unsupported'
          ? await attachmentFallback(supabase, channel, transport, conversationId, message.from, 'voice')
          : await notice(supabase, transport, channel.id, conversationId, message.from, reply[0], reply[1])
    }
    console.info(`[${SOURCE}] voice note not read`, { channelId: channel.id, conversationId, messageId: message.messageId, kind: read.kind, reason: read.reason, send })
    return { kind: 'not_text', type: message.type, conversationId, send }
  }

  const { error } = await supabase
    .from('messages')
    .update({
      content: read.text,
      metadata: {
        [typeKey]: message.type,
        transcript: true,
        voice: read.voice,
        ...(read.seconds !== null ? { seconds: read.seconds } : {}),
        ...(read.truncated ? { truncated: true } : {}),
        ...(read.languages.length ? { languages: read.languages } : {}),
      },
    })
    .eq('id', rowId)
  if (error) throw error
  return answerMessage(supabase, channel, transport, message, conversationId, autoReply, rowId, read.text, { fromVoice: true })
}

/** The stored message, answered through the pipeline, and the outcome sent back through the transport */
async function answerMessage(
  supabase: SupabaseClient,
  channel: InboundChannel,
  transport: Transport,
  message: Inbound,
  conversationId: string,
  autoReply: boolean,
  userMessageId: string,
  text: string,
  options: { fromVoice?: boolean; attachmentNotSeen?: boolean; imageDocument?: boolean }
): Promise<InboundDisposition> {
  // Seen, then typing, while the model works (src/lib/meta/typing.ts): only where the bot is the one answering.
  // Not awaited: a failed sender action never holds the reply, and it never throws
  const startedAt = Date.now()
  const typing = autoReply ? showTyping({ supabase, platform: transport.name, channelId: channel.id, to: message.from, messageId: message.messageId }) : null
  // The reply row is written by the pipeline; it is written as 'sending', and its id kept for the send's answer
  let replyRowId: string | null = null
  const store = trackedStore(
    conversationStore({ supabase, clientId: channel.client_id, conversationId, source: SOURCE }),
    supabase,
    conversationId,
    transport,
    (id) => {
      replyRowId = id
    }
  )

  const outcome = await replyToMessage({
    supabase,
    channel,
    conversationId,
    autoReply,
    userMessage: { id: userMessageId },
    message: text,
    store,
    source: SOURCE,
    knownContact: message.knownContact,
    surface: transport.name,
    ...(options.fromVoice ? { fromVoice: true } : {}),
    ...(options.attachmentNotSeen ? { attachmentNotSeen: true } : {}),
    ...(options.imageDocument ? { imageDocument: true } : {}),
  })

  let send: Sent = 'none'
  switch (outcome.kind) {
    case 'reply':
    case 'fallback':
      // A person takes a moment to type: the pause is what is left of it after the model's own time
      if (typing) await typing
      if (maxDelayMs() > 0) await sleep(replyDelay(outcome.reply.length, Date.now() - startedAt))
      send = await sendRow(supabase, transport, channel.id, conversationId, replyRowId, message.from, outcome.reply)
      break
    case 'handoff':
      send = await notice(supabase, transport, channel.id, conversationId, message.from, 'handoff', WHATSAPP_HANDOFF_AR)
      break
    case 'unavailable':
      send = await notice(supabase, transport, channel.id, conversationId, message.from, 'unavailable', WHATSAPP_UNAVAILABLE_AR)
      break
    case 'withheld':
      // Something newer arrived while this was answered: its own run speaks, or a person has
      break
  }
  console.info(`[${SOURCE}] answered`, { channelId: channel.id, conversationId, messageId: message.messageId, outcome: outcome.kind, send })
  return { kind: 'answered', conversationId, outcome: outcome.kind, send }
}

/**
 * The sender's direct-message conversation on this channel, by the id Meta
 * gives (the number, or the PSID); opened on their first message. One per
 * person: the database refuses a second (conversations_one_per_contact), so
 * two first messages at once both land in the one that was opened. THE KEY IS
 * (channel, contact, thread 'dm') and nothing else: never the id alone, never
 * a lookup that turns one id into another. A comment thread with the same
 * person on the same channel is a different conversation (thread
 * 'comments'), because on Facebook a commenter's id is their PSID and the
 * public side must never read the private one.
 */
export async function conversationFor(supabase: SupabaseClient, channel: InboundChannel, contact: string, profileName?: string) {
  const find = async () => {
    const { data, error } = await supabase
      .from('conversations')
      .select('id, auto_reply_enabled')
      .eq('channel_id', channel.id)
      .eq('contact_identifier', contact)
      .eq('thread', 'dm')
      .maybeSingle<{ id: string; auto_reply_enabled: boolean }>()
    if (error) throw error
    return data ? { conversationId: data.id, autoReply: data.auto_reply_enabled } : null
  }
  const existing = await find()
  if (existing) return existing

  const { data: created, error: insertError } = await supabase
    .from('conversations')
    .insert({
      client_id: channel.client_id,
      channel_id: channel.id,
      contact_identifier: contact,
      contact_name: profileName?.trim().slice(0, 100) || null,
      thread: 'dm',
      status: 'new',
    })
    .select('id')
    .single<{ id: string }>()
  if (insertError) {
    // Two messages from one person at once: the other one opened it first
    // (conversations_one_per_contact, 20261114100000). That one is theirs
    if (insertError.code === '23505') {
      const winner = await find()
      if (winner) return winner
    }
    throw insertError
  }
  return { conversationId: created.id, autoReply: true }
}

type SendRecord = { transport: string; state: 'sending' | 'sent' | 'failed'; messageId?: string | null }
const sending = (transport: Transport): SendRecord => ({ transport: transport.name, state: 'sending' })

/** The pipeline's store, with the reply row written as 'sending' and its id handed back */
function trackedStore(base: ReplyStore, supabase: SupabaseClient, conversationId: string, transport: Transport, onRow: (id: string) => void): ReplyStore {
  return {
    ...base,
    async insertReply(row, answers) {
      // conversations.last_message_* is kept current by a trigger on messages
      const written = { content: row.content, metadata: { ...row.metadata, send: sending(transport) } }
      if (answers) {
        // Only while it is still the answer: nothing newer from the person, no reply from a person since
        const { id, withheld, error } = await insertBotReply(supabase, conversationId, answers, written)
        if (id) onRow(id)
        return { error, withheld }
      }
      const { data, error } = await supabase
        .from('messages')
        .insert({ conversation_id: conversationId, role: 'assistant', ...written })
        .select('id')
        .single<{ id: string }>()
      if (data) onRow(data.id)
      return { error }
    },
  }
}

/**
 * A message, or a referral on its own, said this person came from an ad
 * (inboundAdReferrals): the conversation is marked with when. Captured only:
 * nothing reads it to send yet. Their private-message conversation on this
 * channel, if it exists: a referral with no message opens none.
 */
export async function noteAdReferral(supabase: SupabaseClient, channelId: string, contact: string): Promise<void> {
  const { error } = await supabase.from('conversations').update({ ad_started_at: new Date().toISOString() }).eq('channel_id', channelId).eq('contact_identifier', contact).eq('thread', 'dm')
  if (error) console.error(`[${SOURCE}] noting the ad a conversation came from failed`, { channelId, error: errorForLog(error) })
}

/**
 * THE ASSISTANT WRITES FIRST: a follow-up to a customer who went quiet
 * (src/lib/follow-up.ts), sent the way every reply of the bot's is. The row
 * is written through insert_bot_reply against the customer's last message, so
 * it is WITHHELD, never written, if they or a person at the business wrote
 * in the meantime: the check and the insert are one statement under the
 * conversation's lock. Then typing (no "seen": there is no new message to
 * have seen), the send, and its result on the row, as for any reply.
 * Messenger and Instagram only.
 */
export async function sendFollowUpMessage({
  supabase,
  channel,
  conversationId,
  to,
  answers,
  body,
  metadata,
}: {
  supabase: SupabaseClient
  channel: { id: string; type: 'facebook' | 'instagram' }
  conversationId: string
  /** The customer, as the transport identifies them (conversations.contact_identifier) */
  to: string
  /** The customer's last message: the follow-up is written only while it is still the last word from them or from a person */
  answers: string
  body: string
  metadata: Record<string, unknown>
}): Promise<{ kind: 'withheld'; by: string } | { kind: 'error' } | { kind: 'sent' | 'not_sent'; send: Sent; messageId: string }> {
  const transport = channel.type === 'instagram' ? INSTAGRAM : MESSENGER
  const { id, withheld, error } = await insertBotReply(supabase, conversationId, answers, { content: body, metadata: { ...metadata, transport: transport.name, send: sending(transport) } })
  if (withheld) return { kind: 'withheld', by: withheld }
  if (error || !id) {
    console.error(`[${SOURCE}] writing the follow-up failed`, { channelId: channel.id, conversationId, error: errorForLog(error) })
    return { kind: 'error' }
  }
  await showTyping({ supabase, platform: transport.name, channelId: channel.id, to, messageId: answers, seen: false })
  const send = await sendRow(supabase, transport, channel.id, conversationId, id, to, body)
  return { kind: send === 'sent' ? 'sent' : 'not_sent', send, messageId: id }
}

/** Sends a row already written as 'sending', and records what became of it */
async function sendRow(supabase: SupabaseClient, transport: Transport, channelId: string, conversationId: string, rowId: string | null, to: string, body: string): Promise<Sent> {
  const result = await transport.send({ supabase, channelId, to, body })
  if (!rowId) {
    console.error(`[${SOURCE}] a reply was sent without its row id: its send is not recorded`, { channelId, conversationId, send: result.kind })
    return result.kind
  }
  // A WhatsApp status that came before this answer is applied here (src/lib/meta/delivery.ts)
  await recordResult(supabase, rowId, transport.name, result)
  return result.kind
}

type Notice = 'handoff' | 'unavailable' | 'unsupported' | 'attachment' | 'media_failed' | 'unclear_audio' | 'audio_too_long' | `image_${ImageReplyKind}`

/** Said every time it applies: each of these answers one voice note that failed, and a customer who sends it again is answered again, not met with silence */
const ALWAYS_DUE: Notice[] = ['media_failed', 'unclear_audio', 'audio_too_long', 'image_too_large', 'image_unreadable', 'image_medical', 'image_view_once']
type Outbound = { role: string; content: string; created_at: string; metadata: { notice?: string } | null }

/**
 * Whether a notice still has something to say, read from the conversation's
 * outbound messages, newest first:
 *   handoff      stops at the first human agent's message (a person has
 *                spoken: nothing left to say) or at an earlier handoff notice
 *                (already told); an ordinary bot reply means a new stretch.
 *   unavailable  not if the last outbound message is already it.
 *   unsupported  not if the last outbound message is already it (a second
 *                voice note in a row); anything else said since means it is
 *                due again.
 */
function stillDue(kind: Notice, outbound: Outbound[], now = Date.now()) {
  if (ALWAYS_DUE.includes(kind)) return true
  // The attachment fallback: once per conversation per ten minutes, whatever was said in between
  if (kind === 'attachment') return !outbound.some((m) => m.metadata?.notice === 'attachment' && now - Date.parse(m.created_at) < FALLBACK_WINDOW_MS)
  for (const message of outbound) {
    const notice = message.metadata?.notice
    if (kind === 'handoff') {
      if (message.role === 'agent') return false
      if (notice === 'handoff') return false
      if (!notice) return true
      continue
    }
    return notice !== kind
  }
  return true
}

/** A notice the clinic speaks: written to the conversation first, as 'sending', then sent, and its send recorded */
async function notice(supabase: SupabaseClient, transport: Transport, channelId: string, conversationId: string, to: string, kind: Notice, body: string): Promise<Sent> {
  const { data: outbound, error } = await supabase
    .from('messages')
    .select('role, content, created_at, metadata')
    .eq('conversation_id', conversationId)
    .in('role', ['assistant', 'agent'])
    .order('seq', { ascending: false })
    .limit(50)
    .returns<Outbound[]>()
  if (error) throw error
  if (!stillDue(kind, outbound)) return 'already_told'

  const { data: row, error: insertError } = await supabase
    .from('messages')
    .insert({ conversation_id: conversationId, role: 'assistant', content: body, metadata: { notice: kind, transport: transport.name, send: sending(transport) } })
    .select('id')
    .single<{ id: string }>()
  if (insertError) throw insertError
  return sendRow(supabase, transport, channelId, conversationId, row.id, to, body)
}

/**
 * What a customer is told when they send something the assistant cannot read
 * (src/lib/meta/attachment-fallback.ts): the conversation is marked for a
 * person (the bot stays on), and the fallback goes out once per ten minutes,
 * in the conversation's language.
 */
async function attachmentFallback(supabase: SupabaseClient, channel: InboundChannel, transport: Transport, conversationId: string, to: string, kind: FallbackKind): Promise<Sent> {
  await markAttachmentForPerson(supabase, channel, conversationId)
  return notice(supabase, transport, channel.id, conversationId, to, 'attachment', fallbackText(kind, await conversationLanguage(supabase, channel.client_id, conversationId)))
}

/** media_failed is the reason the column allows for "look at what the customer sent": the attachment is not stored here */
async function markAttachmentForPerson(supabase: SupabaseClient, channel: InboundChannel, conversationId: string) {
  await conversationStore({ supabase, clientId: channel.client_id, conversationId, source: SOURCE }).markForPerson('media_failed')
}

/** The client's bot language; when it speaks both, the language of the customer's latest words, Arabic when there are none */
async function conversationLanguage(supabase: SupabaseClient, clientId: string, conversationId: string): Promise<'ar' | 'en'> {
  try {
    const { language } = await loadBotSettings(supabase, clientId)
    if (language !== 'both') return language
    const { data } = await supabase.from('messages').select('content').eq('conversation_id', conversationId).eq('role', 'user').order('seq', { ascending: false }).limit(5).returns<{ content: string }[]>()
    const spoken = (data ?? []).find((row) => /\p{L}/u.test(row.content))
    return spoken && !/[؀-ۿ]/.test(spoken.content) ? 'en' : 'ar'
  } catch (error) {
    console.error(`[${SOURCE}] reading the conversation's language failed`, errorForLog(error))
    return 'ar'
  }
}

type OutboundRow = { id: string; content: string; created_at: string; metadata: RowMetadata | null }

/** The app id Meta puts on a message typed in the Page inbox (message_echoes reference, Graph v12.0+) */
const PAGE_INBOX_APP_ID = '26390203743090'
/** How far an echo's time may be from our row's for the same text to be the same message: the reply's pause, a send's two 15 s attempts, and room */
const SAME_MESSAGE_MS = 2 * 60_000

/** Whose app an echo says it came from. 'absent' is what Instagram's docs lead us to expect */
function echoApp(appId: string | undefined): 'ours' | 'page_inbox' | 'other' | 'absent' {
  if (!appId) return 'absent'
  if (appId === process.env.META_APP_ID) return 'ours'
  return appId === PAGE_INBOX_APP_ID ? 'page_inbox' : 'other'
}

/** A text as compared with its echo: composed form, no invisible direction marks, whitespace as single spaces */
const comparable = (value: string) => value.normalize('NFC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim()

/**
 * THE PAGE SENT A MESSAGE: OURS, OR A PERSON AT THE CLINIC'S.
 *
 * Ours, when any of these holds:
 *   1. MESSENGER ONLY: its app_id is our app's (META_APP_ID). Whatever our
 *      app sends is stored where it is sent, so it is never stored again
 *      here, with or without a row found below (which still takes the mid).
 *      Until 20 December 2026 app_id decided nothing (01c0434: Meta might
 *      stop sending it, or send ours on a person's message too). Messenger
 *      documents it as the app that sent the message, with the Page inbox's
 *      own id for what is typed there; dropped, the rules below decide.
 *      Instagram documents none, so there the old reason stands: it is
 *      logged and decides nothing, or a person's reply could be lost.
 *   2. a row of the conversation carries the echo's mid as its sent id.
 *   3. a row still 'sending' or 'failed', with no id, has the echo's text:
 *      the echo came before the send's answer was recorded, or the send
 *      timed out after Meta took it. The row takes the mid, and is
 *      delivered.
 *   4. a row we sent within SAME_MESSAGE_MS of the echo has its text, under
 *      another id or none (20 December 2026). Until then the id was the only
 *      test once the send was recorded, so an echo whose mid was not the id
 *      we kept was filed as a person's, and the bot stood down. A send
 *      retried after Meta had taken it leaves the same trace. Logged with
 *      both ids.
 * The text has to match in 3 and 4: a person typing while our reply is on
 * its way is a person, and their message must not be swallowed as ours. An
 * echo that says it was typed in the Page inbox (Messenger, as in 1) is never
 * matched by text.
 *
 * Anything else is a person at the clinic. It is stored as an agent
 * message, which hands the conversation to people (the
 * sync_conversation_last_message trigger turns auto-reply off), exactly as a
 * reply from the dashboard does. An echo to someone with no conversation yet
 * (the clinic wrote first) opens one.
 */
async function handleEcho(
  supabase: SupabaseClient,
  channel: InboundChannel,
  echo: Extract<InboundMessengerEvent, { kind: 'echo' }>,
  transport: Transport,
  progress?: HandlerProgress,
  profileName?: string
): Promise<InboundDisposition> {
  if (!isLive(channel)) return { kind: 'inactive' }
  const { conversationId } = await conversationFor(supabase, channel, echo.to, profileName)
  const app = echoApp(echo.appId)
  // Decides on Messenger only; logged on both, so what Instagram sends is known
  const decidingApp = transport === MESSENGER ? app : 'absent'
  const facts = { channelId: channel.id, conversationId, messageId: echo.messageId, app }

  const { data: rows, error } = await supabase
    .from('messages')
    .select('id, content, created_at, metadata')
    .eq('conversation_id', conversationId)
    // A person's reply from the dashboard is sent by us too, and echoed like the bot's
    .in('role', ['assistant', 'agent'])
    .order('seq', { ascending: false })
    .limit(50)
    .returns<OutboundRow[]>()
  if (error) throw error

  if (rows.some((row) => row.metadata?.send?.messageId === echo.messageId)) {
    console.info(`[${SOURCE}] echo of ours`, facts)
    return { kind: 'echo_ours', conversationId }
  }

  // Nothing was written up to here: only reads. What follows writes (HandlerProgress)
  if (progress) progress.touched = true
  const echoed = echo.text?.trim()
  const sameText = echoed && decidingApp !== 'page_inbox' ? rows.filter((row) => row.metadata?.send && comparable(row.content) === comparable(echoed)) : []
  const echoedAt = echo.sentAt ?? Date.now()
  const sentNear = (row: OutboundRow) => Math.abs(echoedAt - Date.parse(row.metadata?.send?.at ?? row.created_at)) <= SAME_MESSAGE_MS
  const unsettled = sameText.find((row) => ['sending', 'failed'].includes(row.metadata?.send?.state ?? '') && !row.metadata?.send?.messageId)
  const match = unsettled ?? sameText.find(sentNear)
  if (match && !match.metadata?.send?.messageId) {
    // Delivered after all: a failure marker on it would be wrong
    const rest: RowMetadata = { ...(match.metadata ?? {}) }
    delete rest.delivery
    const { error: updateError } = await supabase
      .from('messages')
      .update({ metadata: { ...rest, send: { transport: transport.name, state: 'sent', messageId: echo.messageId } } })
      .eq('id', match.id)
    if (updateError) throw updateError
    console.info(`[${SOURCE}] echo of ours, before its send was recorded`, facts)
    return { kind: 'echo_ours', conversationId }
  }
  if (match) {
    console.warn(`[${SOURCE}] echo of ours, under another id`, { ...facts, recordedId: match.metadata?.send?.messageId })
    return { kind: 'echo_ours', conversationId }
  }
  if (decidingApp === 'ours') {
    console.warn(`[${SOURCE}] echo of ours by its app, with no row of it`, facts)
    return { kind: 'echo_ours', conversationId }
  }

  const content = echoed || WHATSAPP_PLACEHOLDER_AR[placeholderFor(echo.type)]
  const { error: insertError } = await supabase
    .from('messages')
    .insert({ conversation_id: conversationId, role: 'agent', content, metadata: { transport: transport.name, echo: true, messageId: echo.messageId, [`${transport.name}_type`]: echo.type } })
  if (insertError) throw insertError
  console.info(`[${SOURCE}] echo of a person at the clinic`, facts)
  return { kind: 'echo_agent', conversationId }
}
