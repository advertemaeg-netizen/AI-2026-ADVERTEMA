import 'server-only'
import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Meta's webhook (WhatsApp Cloud API, Messenger, Instagram): receive and log.
 *
 * What is logged is the shape of a delivery, never its content: no message
 * text, no sender (a WhatsApp sender is a phone number, a Messenger one a
 * page-scoped id that identifies the person), no contact names. Only Meta's
 * own ids, the business's ids (the WhatsApp phone_number_id, the page id) and
 * types and timestamps. Anything added here must keep to that.
 *
 * ONE EXCEPTION, FOR A TEST WINDOW ONLY: while META_TEST_ID_HASH_SECRET is
 * set, the person ids on a Messenger or Instagram delivery (a sender, a
 * recipient, a commenter's from.id) are logged as a 12-hex keyed hash of the
 * id, never the id. Two hashes are equal exactly when the ids are, which is
 * all the receive-only test needs (is a commenter's id the id their DM
 * carries?). The secret exists for that test alone, is not the app secret,
 * and is thrown away after it, so the hashes cannot be matched again. Unset,
 * no person field is logged at all. An id equal to the entry's own (the Page
 * or the Instagram account, a business id) is logged as 'business'.
 */

const SIGNATURE = /^sha256=([0-9a-f]{64})$/

/** The header's form alone, so an unsigned or malformed request is refused before its body is read */
export function signatureDigest(header: string | null): Buffer | null {
  const match = header?.trim().toLowerCase().match(SIGNATURE)
  return match ? Buffer.from(match[1], 'hex') : null
}

/** X-Hub-Signature-256: an HMAC-SHA256 of the raw body, keyed with the app secret */
export function signatureMatches(rawBody: Buffer, digest: Buffer, appSecret: string) {
  const expected = createHmac('sha256', appSecret).update(rawBody).digest()
  return expected.length === digest.length && timingSafeEqual(expected, digest)
}

export type MetaChannel = 'whatsapp' | 'messenger' | 'instagram' | 'unknown'

/** One event in a delivery, as logged */
export type EventShape = {
  /** message, status (WhatsApp), or Messenger's event key: postback, read, delivery, reaction… */
  kind: string
  /** The WhatsApp change's field ('messages', 'account_update'…); absent for Messenger */
  field?: string
  /** wamid… or Messenger's mid */
  messageId?: string
  /** text, image, audio, interactive… */
  messageType?: string
  /** WhatsApp status: sent, delivered, read, failed */
  status?: string
  /** A WhatsApp status's error codes, never their text (which can quote the message) */
  errorCodes?: number[]
  /** Messenger: the business's own message, echoed back */
  echo?: true
  /** As Meta sent it: seconds (WhatsApp) or milliseconds (Messenger) */
  timestamp?: string | number
  /** Messenger/Instagram message: whether it carries text (a story mention may or may not); never the text */
  hasText?: boolean
  /** Instagram: a reply to the business's story */
  storyReply?: true
  /** Instagram: the person deleted the message */
  deleted?: true
  /** Messenger/Instagram: who sent and who received, as a Party (see idParty) */
  sender?: Party
  recipient?: Party
  /** A Page feed or Instagram comment change: Meta's own values, never the content */
  item?: string
  verb?: string
  commentId?: string
  postId?: string
  parentId?: string
  mediaId?: string
  mediaProductType?: string
  /** The change's author as a Party, the names of the keys its from carries (never their values), and the id's length */
  from?: Party
  fromKeys?: string[]
  fromIdLength?: number
  /** The names of the keys the change's value carries, never their values: the delivery's shape */
  valueKeys?: string[]
  /**
   * WhatsApp account_update: the event, and the ids that say which account it
   * is about. All business ids (the WABA, the portfolios, our app), never a
   * person's. Logged so one delivery settles which id Meta puts in entry.id
   * (.scratch/coexistence-design.md, "WhatsApp disconnect detection").
   */
  event?: string
  wabaInfo?: { wabaId?: string; ownerBusinessId?: string; partnerAppId?: string; solutionPartnerBusinessIds?: string[] }
  disconnection?: { reason?: string; initiatedBy?: string }
}

/** 'business' for the entry's own id (the Page or the Instagram account), otherwise a 12-hex keyed hash of the id */
export type Party = string

export type EntryShape = {
  /** WhatsApp: the business account (WABA) id; Messenger/Instagram: the page or account id */
  entryId?: string
  /** The id a channel would be found by: WhatsApp's phone_number_id, otherwise the entry id */
  businessId?: string
  time?: number
  events: EventShape[]
}

export type DeliveryShape = { object: string; channel: MetaChannel; entries: EntryShape[] }

const CHANNELS: Record<string, MetaChannel> = {
  whatsapp_business_account: 'whatsapp',
  page: 'messenger',
  instagram: 'instagram',
}

// The channels table's type for each, where the business's id is external_id
export const CHANNEL_TYPE: Record<MetaChannel, string | null> = {
  whatsapp: 'whatsapp',
  messenger: 'facebook',
  instagram: 'instagram',
  unknown: null,
}

// Messenger's event keys besides the sender, recipient and timestamp
const MESSAGING_KINDS = ['message', 'postback', 'read', 'delivery', 'reaction', 'referral', 'optin', 'account_linking']

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : [])
const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
const stamp = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? value : undefined)

/**
 * The delivery reduced to what may be logged. Every field is picked by name,
 * so anything Meta adds later stays out of the log until it is chosen here.
 */
export function deliveryShape(payload: unknown, options: { idHashSecret?: string } = {}): DeliveryShape {
  const body = isObject(payload) ? payload : {}
  const object = text(body.object) ?? 'unknown'
  const channel = CHANNELS[object] ?? 'unknown'

  const entries = list(body.entry).map((entry): EntryShape => {
    const entryId = text(entry.id)
    const time = typeof entry.time === 'number' ? entry.time : undefined
    if (channel === 'whatsapp') return { entryId, time, ...whatsappEntry(entry) }
    const party = idParty(entryId, options.idHashSecret)
    return {
      entryId,
      businessId: entryId,
      time,
      events: [...list(entry.messaging).map((event) => messagingEvent(event, party)), ...entryChanges(entry).map((change) => changeEvent(change, party))],
    }
  })
  return { object, channel, entries }
}

/**
 * How a person id is logged: 'business' when it is the entry's own, the
 * keyed hash while the test secret is set, otherwise not at all.
 */
function idParty(entryId: string | undefined, secret: string | undefined) {
  return (id: unknown): Party | undefined => {
    const value = typeof id === 'string' ? id : typeof id === 'number' ? String(id) : undefined
    if (value === undefined) return undefined
    if (value === entryId) return 'business'
    if (!secret) return undefined
    return createHmac('sha256', secret).update(value).digest('hex').slice(0, 12)
  }
}

/**
 * A Page or Instagram entry's changes. Instagram's documented shape for
 * Business Login puts one change's field and value on the entry itself, not
 * in changes[]; both are read, so whichever arrives is seen.
 */
function entryChanges(entry: Json): Json[] {
  const changes = list(entry.changes)
  if (typeof entry.field === 'string') changes.push({ field: entry.field, value: entry.value })
  return changes
}

function changeEvent(change: Json, party: (id: unknown) => Party | undefined): EventShape {
  const field = text(change.field)
  const value = isObject(change.value) ? change.value : {}
  const from = isObject(value.from) ? value.from : undefined
  const media = isObject(value.media) ? value.media : {}
  // Instagram names a comment's id comment_id on one login path and id on the other
  const commentId = text(value.comment_id) ?? (field === 'comments' || field === 'live_comments' ? text(value.id) : undefined)
  const fromId = from ? (typeof from.id === 'string' || typeof from.id === 'number' ? String(from.id) : undefined) : undefined
  const sender = from ? party(from.id) : undefined
  const shape: EventShape = {
    kind: 'change',
    field,
    item: text(value.item),
    verb: text(value.verb),
    commentId,
    postId: text(value.post_id),
    parentId: text(value.parent_id),
    mediaId: text(media.id) ?? text(value.media_id),
    mediaProductType: text(media.media_product_type),
    hasText: typeof value.message === 'string' ? value.message.length > 0 : typeof value.text === 'string' ? value.text.length > 0 : undefined,
    ...(sender ? { from: sender } : {}),
    ...(from ? { fromKeys: Object.keys(from).sort() } : {}),
    ...(fromId !== undefined ? { fromIdLength: fromId.length } : {}),
    valueKeys: Object.keys(value).sort(),
  }
  return Object.fromEntries(Object.entries(shape).filter(([, v]) => v !== undefined)) as EventShape
}

/** An account_update's event and business ids, by name: nothing else of the value */
function accountUpdateShape(value: Json): Pick<EventShape, 'event' | 'wabaInfo' | 'disconnection' | 'valueKeys'> {
  const info = isObject(value.waba_info) ? value.waba_info : null
  const partners = info ? list(info.solution_partner_business_ids as unknown).flatMap((id) => (typeof id === 'string' || typeof id === 'number' ? [String(id)] : [])) : []
  const wabaInfo = info
    ? {
        ...(idOf(info.waba_id) ? { wabaId: idOf(info.waba_id) } : {}),
        ...(idOf(info.owner_business_id) ? { ownerBusinessId: idOf(info.owner_business_id) } : {}),
        ...(idOf(info.partner_app_id) ? { partnerAppId: idOf(info.partner_app_id) } : {}),
        ...(partners.length ? { solutionPartnerBusinessIds: partners } : {}),
      }
    : null
  const cut = isObject(value.disconnection_info) ? value.disconnection_info : null
  return {
    ...(text(value.event) ? { event: text(value.event) } : {}),
    ...(wabaInfo ? { wabaInfo } : {}),
    ...(cut ? { disconnection: { ...(text(cut.reason) ? { reason: text(cut.reason) } : {}), ...(text(cut.initiated_by) ? { initiatedBy: text(cut.initiated_by) } : {}) } } : {}),
    valueKeys: Object.keys(value).sort(),
  }
}

function whatsappEntry(entry: Json): { businessId?: string; events: EventShape[] } {
  let businessId: string | undefined
  const events: EventShape[] = []
  for (const change of list(entry.changes)) {
    const field = text(change.field)
    const value = isObject(change.value) ? change.value : {}
    const metadata = isObject(value.metadata) ? value.metadata : {}
    businessId ??= text(metadata.phone_number_id)

    const messages = list(value.messages)
    const statuses = list(value.statuses)
    for (const message of messages) {
      events.push({ kind: 'message', field, messageId: text(message.id), messageType: text(message.type), timestamp: stamp(message.timestamp) })
    }
    for (const status of statuses) {
      const errorCodes = list(status.errors).flatMap((error) => (typeof error.code === 'number' ? [error.code] : []))
      events.push({
        kind: 'status',
        field,
        messageId: text(status.id),
        status: text(status.status),
        timestamp: stamp(status.timestamp),
        ...(errorCodes.length ? { errorCodes } : {}),
      })
    }
    // A change that is neither (account_update, templates…): its field is enough,
    // and for account_update its event and the account it names
    if (messages.length === 0 && statuses.length === 0) events.push({ kind: 'change', field, ...(field === 'account_update' ? accountUpdateShape(value) : {}) })
  }
  return { businessId, events }
}

function messagingEvent(event: Json, party: (id: unknown) => Party | undefined): EventShape {
  const kind = MESSAGING_KINDS.find((key) => key in event) ?? 'unknown'
  const timestamp = stamp(event.timestamp)
  if (kind !== 'message' || !isObject(event.message)) return { kind, timestamp }

  const message = event.message
  const attachment = list(message.attachments)[0]
  const messageType = attachment ? text(attachment.type) : 'text' in message ? 'text' : undefined
  const replyTo = isObject(message.reply_to) ? message.reply_to : {}
  const sender = party(isObject(event.sender) ? event.sender.id : undefined)
  const recipient = party(isObject(event.recipient) ? event.recipient.id : undefined)
  return {
    kind,
    messageId: text(message.mid),
    messageType,
    timestamp,
    hasText: typeof message.text === 'string' && message.text.length > 0,
    ...(message.is_echo === true ? { echo: true } : {}),
    ...(isObject(replyTo.story) ? { storyReply: true } : {}),
    ...(message.is_deleted === true ? { deleted: true } : {}),
    ...(sender ? { sender } : {}),
    ...(recipient ? { recipient } : {}),
  }
}

/**
 * WHERE AN INBOUND VOICE NOTE OR IMAGE CAN BE FETCHED FROM, as the delivery
 * names it. Content, under the rule of everything in this file that is not
 * deliveryShape: the id and the URL are never logged (a URL identifies the
 * content, and carries Meta's signature). WhatsApp names a media id, to be
 * exchanged for a URL that lives five minutes (src/lib/meta/media.ts);
 * Messenger and Instagram carry the URL itself, in the attachment's payload.
 * Only audio and image are read: nothing else is ever fetched.
 */
export type InboundMedia = {
  /** WhatsApp: the media id */
  id?: string
  /** Messenger and Instagram: the attachment's payload.url */
  url?: string
  mimeType?: string
  /** WhatsApp audio: true for a voice note recorded in the app, false for an audio file sent as one */
  voice?: boolean
}

/** The only attachment types whose media is ever fetched */
export const READABLE_MEDIA_TYPES = ['audio', 'image'] as const

/**
 * AN INBOUND WHATSAPP MESSAGE, WITH ITS CONTENT. For processing only: the
 * sender's number and the text are what the pipeline needs and exactly what
 * the log must never carry (deliveryShape is the log's view). Anything that
 * reads this must keep to the same rule.
 */
export type InboundWhatsAppMessage = {
  /** The WhatsApp phone_number_id the message arrived on: the channel's external_id */
  businessId: string
  /** The wamid, exactly as Meta sent it */
  messageId: string
  /** The sender's number as Meta gives it: digits, no "+" (e.g. "2010…") */
  from: string
  /** text, image, audio, interactive… */
  type: string
  /** The text body, for a text message; for an image, video or document, its caption */
  text?: string
  /** An audio or image message: where to fetch it from. Never logged */
  media?: InboundMedia
  /** For a reaction: the emoji ("" when one is taken back) and the wamid it was put on */
  reaction?: { emoji: string; messageId?: string }
  /** The sender's WhatsApp profile name, when the delivery carries it */
  profileName?: string
  timestamp?: string
}

/** The one WhatsApp webhook field whose messages and statuses are live ones */
export const WHATSAPP_MESSAGES_FIELD = 'messages'

/** The WhatsApp message types whose words sit in `<type>.caption` */
const CAPTIONED_TYPES = ['image', 'video', 'document']

/** An audio or image message's media id, mime type and voice-note flag; nothing for any other type */
function whatsAppMedia(type: string, node: Json | undefined): InboundMedia | undefined {
  if (!node || !(READABLE_MEDIA_TYPES as readonly string[]).includes(type)) return undefined
  const id = text(node.id)
  if (!id) return undefined
  const mimeType = text(node.mime_type)
  return { id, ...(mimeType ? { mimeType } : {}), ...(type === 'audio' ? { voice: node.voice === true } : {}) }
}

export function inboundWhatsAppMessages(payload: unknown): InboundWhatsAppMessage[] {
  const body = isObject(payload) ? payload : {}
  if (text(body.object) !== 'whatsapp_business_account') return []
  const out: InboundWhatsAppMessage[] = []
  for (const entry of list(body.entry)) {
    for (const change of list(entry.changes)) {
      // ONLY THE `messages` FIELD IS A PERSON WRITING TO US. Coexistence's
      // `history` field carries past media in the same value.messages shape
      // (Meta's history webhook reference): read from any field, a fortnight
      // of old photos would arrive as new messages and be answered
      if (change.field !== WHATSAPP_MESSAGES_FIELD) continue
      const value = isObject(change.value) ? change.value : {}
      const metadata = isObject(value.metadata) ? value.metadata : {}
      const businessId = text(metadata.phone_number_id)
      if (!businessId) continue
      const names = new Map(list(value.contacts).map((c) => [text(c.wa_id), text(isObject(c.profile) ? c.profile.name : undefined)]))
      for (const message of list(value.messages)) {
        const messageId = text(message.id)
        const from = text(message.from)
        const type = text(message.type)
        if (!messageId || !from || !type) continue
        // The words come with the message as its body, or, on an image, a video
        // or a document, as the caption under it: message.image.caption. Read
        // from the body alone (until 2026-12-17) a captioned image looked like a
        // message with nothing to read, and its words were lost
        const typed = isObject(message[type]) ? (message[type] as Json) : undefined
        const caption = CAPTIONED_TYPES.includes(type) ? text(typed?.caption) : undefined
        const textBody = isObject(message.text) ? text(message.text.body) : caption
        const media = whatsAppMedia(type, typed)
        const reaction = isObject(message.reaction) ? message.reaction : undefined
        out.push({
          businessId,
          messageId,
          from,
          type,
          ...(textBody !== undefined ? { text: textBody } : {}),
          ...(media ? { media } : {}),
          ...(reaction ? { reaction: { emoji: text(reaction.emoji) ?? '', ...(text(reaction.message_id) ? { messageId: text(reaction.message_id) } : {}) } } : {}),
          ...(names.get(from) ? { profileName: names.get(from) } : {}),
          ...(text(message.timestamp) !== undefined ? { timestamp: text(message.timestamp) } : {}),
        })
      }
    }
  }
  return out
}

/**
 * A WHATSAPP STATUS: what became of a message we sent (sent, delivered, read,
 * failed), keyed by the wamid our send recorded. For processing only: the
 * recipient's number is how the row's conversation is found, and the log
 * never carries it (deliveryShape logs the status and its codes).
 */
export type InboundWhatsAppStatus = {
  /** The WhatsApp phone_number_id the message went from: the channel's external_id */
  businessId: string
  /** The outbound wamid */
  messageId: string
  status: string
  /** The recipient's number as Meta gives it (the conversation's contact_identifier) */
  recipientId?: string
  /** The status's error codes, never their text */
  errorCodes: number[]
}

export function inboundWhatsAppStatuses(payload: unknown): InboundWhatsAppStatus[] {
  const body = isObject(payload) ? payload : {}
  if (text(body.object) !== 'whatsapp_business_account') return []
  const out: InboundWhatsAppStatus[] = []
  for (const entry of list(body.entry)) {
    for (const change of list(entry.changes)) {
      // Statuses of what we sent arrive on `messages` too, and nowhere else
      if (change.field !== WHATSAPP_MESSAGES_FIELD) continue
      const value = isObject(change.value) ? change.value : {}
      const metadata = isObject(value.metadata) ? value.metadata : {}
      const businessId = text(metadata.phone_number_id)
      if (!businessId) continue
      for (const status of list(value.statuses)) {
        const messageId = text(status.id)
        const state = text(status.status)
        if (!messageId || !state) continue
        const recipientId = idOf(status.recipient_id)
        out.push({
          businessId,
          messageId,
          status: state,
          ...(recipientId ? { recipientId } : {}),
          errorCodes: list(status.errors).flatMap((error) => (typeof error.code === 'number' ? [error.code] : [])),
        })
      }
    }
  }
  return out
}

/**
 * A MESSENGER EVENT, WITH ITS CONTENT. For processing only, under the same
 * rule as InboundWhatsAppMessage: the PSID and the text are what the
 * pipeline needs and exactly what the log must never carry.
 *
 *   message   a person wrote to the Page: answered through the pipeline
 *   echo      the Page sent a message: ours (a reply we sent) or a person at
 *             the clinic answering from the Page inbox. Which, is decided by
 *             what we sent, and on Messenger by its app_id too (handleEcho,
 *             inbound.ts)
 *   reaction  a person reacted to a message: stored, never answered
 *
 * `claimId` is what processed_meta_messages records, so a retry does
 * nothing: the mid for a message or an echo. A reaction has no id of its
 * own (its mid is the message reacted to), so it is claimed by that mid, the
 * action, the emoji and the event's timestamp, all Meta's values, which a
 * retry repeats. No person id goes into a claim.
 *
 * Read receipts, deliveries, postbacks (we send no buttons), referrals and
 * optins are not events here: they carry nothing to answer.
 */
export type InboundMessengerEvent =
  | {
      kind: 'message'
      /** The Page the message arrived on: the channel's external_id */
      pageId: string
      claimId: string
      messageId: string
      /** The sender's page-scoped id (PSID) */
      from: string
      /** text, or the first attachment's type: image, audio, video, file, sticker, fallback… */
      type: string
      text?: string
      /** An audio or image attachment: its payload.url. Never logged */
      media?: InboundMedia
    }
  | {
      kind: 'echo'
      pageId: string
      claimId: string
      messageId: string
      /** The PSID the Page's message went to */
      to: string
      type: string
      text?: string
      /** The app that sent it (message.app_id). Documented for Messenger; Instagram's docs do not list it, so it may be absent */
      appId?: string
      /** When Meta says it was sent, in ms (the event's timestamp; one given in seconds is converted) */
      sentAt?: number
    }
  | {
      kind: 'reaction'
      pageId: string
      claimId: string
      from: string
      /** The emoji ('' when Meta sends none), react or unreact, and the mid it was put on */
      reaction: { emoji: string; action: string; messageId: string }
    }

export function inboundMessengerEvents(payload: unknown): InboundMessengerEvent[] {
  return messagingEvents(payload, 'page')
}

/**
 * AN INSTAGRAM DIRECT MESSAGE, WITH ITS CONTENT: the same shape as
 * Messenger's (entry.messaging, mid, is_echo, attachments), keyed by the
 * Instagram account instead of the Page (`pageId` here is the account id,
 * the channel's external_id) and by the person's Instagram-scoped id. Echoes
 * arrive on the `messages` field (seen on the review clinic, 2026-11-08,
 * sender the account itself, recipient the person). A story mention is a
 * message whose attachment type is story_mention.
 */
export function inboundInstagramEvents(payload: unknown): InboundMessengerEvent[] {
  return messagingEvents(payload, 'instagram')
}

function messagingEvents(payload: unknown, object: 'page' | 'instagram'): InboundMessengerEvent[] {
  const body = isObject(payload) ? payload : {}
  if (text(body.object) !== object) return []
  const out: InboundMessengerEvent[] = []
  for (const entry of list(body.entry)) {
    const pageId = text(entry.id)
    if (!pageId) continue
    for (const event of list(entry.messaging)) {
      const sender = isObject(event.sender) ? idOf(event.sender.id) : undefined
      const recipient = isObject(event.recipient) ? idOf(event.recipient.id) : undefined
      if (isObject(event.message)) {
        const message = event.message
        const messageId = text(message.mid)
        if (!messageId || message.is_deleted === true) continue
        const type = messengerType(message)
        const textBody = typeof message.text === 'string' ? message.text : undefined
        if (message.is_echo === true) {
          if (!recipient || recipient === pageId) continue
          const appId = idOf(message.app_id)
          out.push({
            kind: 'echo',
            pageId,
            claimId: messageId,
            messageId,
            to: recipient,
            type,
            ...(textBody !== undefined ? { text: textBody } : {}),
            ...(appId ? { appId } : {}),
            ...(typeof event.timestamp === 'number' ? { sentAt: event.timestamp < 1e12 ? event.timestamp * 1000 : event.timestamp } : {}),
          })
        } else {
          // A message from the Page itself without the echo flag is not a person writing to it
          if (!sender || sender === pageId) continue
          const media = messengerMedia(message, type)
          out.push({ kind: 'message', pageId, claimId: messageId, messageId, from: sender, type, ...(textBody !== undefined ? { text: textBody } : {}), ...(media ? { media } : {}) })
        }
        continue
      }
      if (isObject(event.reaction)) {
        const reaction = event.reaction
        const messageId = text(reaction.mid)
        if (!messageId || !sender || sender === pageId) continue
        const action = text(reaction.action) ?? 'react'
        const emoji = text(reaction.emoji) ?? ''
        const timestamp = stamp(event.timestamp) ?? ''
        out.push({ kind: 'reaction', pageId, claimId: `reaction:${messageId}:${action}:${emoji}:${timestamp}`, from: sender, reaction: { emoji, action, messageId } })
      }
    }
  }
  return out
}

/**
 * WHAT THE PARSER ABOVE LEAVES OUT, BY REASON (19 December 2026), for the
 * log only: a Messenger or Instagram event that is never claimed, stored or
 * answered used to show only as a gap between the delivery's shape and its
 * outcomes, and a standby entry did not show at all. One reason per event,
 * never an id and never text:
 *
 *   standby         the entry came on the standby channel: another app owns the thread
 *   handover        a thread-control event (pass, take, request, app roles)
 *   postback        a button press (we send no buttons)
 *   referral        a referral on its own, with no message (an ad or a link opened the thread)
 *   read            a read receipt
 *   delivery        a delivery receipt
 *   edit            the person edited a message
 *   optin           an opt-in
 *   unsend          the person deleted a message (is_deleted)
 *   self_sender     a message whose sender is the business itself, without the echo flag
 *   echo_no_recipient  an echo with no recipient, or addressed to the business itself
 *   no_message_id   a message or reaction without Meta's id
 *   no_sender       a message or reaction without a sender
 *   other           anything else
 *
 * The conditions are the parser's own, in the same order: an event is listed
 * here exactly when messagingEvents returns nothing for it.
 */
export type MessagingDropReason =
  | 'standby'
  | 'handover'
  | 'postback'
  | 'referral'
  | 'read'
  | 'delivery'
  | 'edit'
  | 'optin'
  | 'unsend'
  | 'self_sender'
  | 'echo_no_recipient'
  | 'no_message_id'
  | 'no_sender'
  | 'other'

const HANDOVER_KEYS = ['pass_thread_control', 'take_thread_control', 'request_thread_control', 'app_roles']

export function droppedMessagingEvents(payload: unknown): MessagingDropReason[] {
  const body = isObject(payload) ? payload : {}
  const object = text(body.object)
  if (object !== 'page' && object !== 'instagram') return []
  const out: MessagingDropReason[] = []
  for (const entry of list(body.entry)) {
    for (let i = 0; i < list(entry.standby).length; i += 1) out.push('standby')
    const pageId = text(entry.id)
    if (!pageId) continue
    for (const event of list(entry.messaging)) {
      const sender = isObject(event.sender) ? idOf(event.sender.id) : undefined
      const recipient = isObject(event.recipient) ? idOf(event.recipient.id) : undefined
      if (isObject(event.message)) {
        const message = event.message
        if (message.is_deleted === true) out.push('unsend')
        else if (!text(message.mid)) out.push('no_message_id')
        else if (message.is_echo === true) {
          if (!recipient || recipient === pageId) out.push('echo_no_recipient')
        } else if (!sender) out.push('no_sender')
        else if (sender === pageId) out.push('self_sender')
        continue
      }
      if (isObject(event.reaction)) {
        if (!text(event.reaction.mid)) out.push('no_message_id')
        else if (!sender) out.push('no_sender')
        else if (sender === pageId) out.push('self_sender')
        continue
      }
      if (HANDOVER_KEYS.some((key) => key in event)) out.push('handover')
      else if ('postback' in event) out.push('postback')
      else if ('referral' in event) out.push('referral')
      else if ('read' in event) out.push('read')
      else if ('delivery' in event) out.push('delivery')
      else if ('message_edit' in event) out.push('edit')
      else if ('optin' in event) out.push('optin')
      else out.push('other')
    }
  }
  return out
}

/**
 * A CONVERSATION AN AD STARTED (19 December 2026): CAPTURED, NOTHING ELSE.
 * Meta allows a business seven days, not twenty-four hours, after the first
 * message that follows a click on a Click-to-Messenger or Click-to-Direct ad.
 * Nothing sends by that yet (src/lib/follow-up-timing.ts, AD_WINDOW_ENABLED):
 * no real referral has been seen arrive here, and the subscriptions are as
 * they were. This reads the two places the docs put one, so the day one does
 * arrive its shape is on record and the conversation is marked:
 *
 *   on a message    event.message.referral, or event.referral beside a message
 *   on its own      event.referral with no message (the thread existed already)
 *
 * It is an ad's when its source is ADS or it names an ad (ad_id, or
 * ads_context_data). `shape` is the referral's key names and the types of
 * their values, never a value: no ad id, no ref, no person.
 */
export type InboundAdReferral = { pageId: string; from: string; kind: 'message' | 'standalone'; shape: Record<string, string> }

const typeName = (value: unknown) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value)

export function inboundAdReferrals(payload: unknown): InboundAdReferral[] {
  const body = isObject(payload) ? payload : {}
  const object = text(body.object)
  if (object !== 'page' && object !== 'instagram') return []
  const out: InboundAdReferral[] = []
  for (const entry of list(body.entry)) {
    const pageId = text(entry.id)
    if (!pageId) continue
    for (const event of list(entry.messaging)) {
      const from = isObject(event.sender) ? idOf(event.sender.id) : undefined
      if (!from || from === pageId) continue
      const message = isObject(event.message) ? event.message : null
      if (message?.is_echo === true) continue
      const referral = message && isObject(message.referral) ? message.referral : isObject(event.referral) ? event.referral : null
      if (!referral) continue
      const fromAd = text(referral.source)?.toUpperCase() === 'ADS' || 'ad_id' in referral || 'ads_context_data' in referral
      if (!fromAd) continue
      out.push({ pageId, from, kind: message ? 'message' : 'standalone', shape: Object.fromEntries(Object.keys(referral).sort().map((key) => [key, typeName(referral[key])])) })
    }
  }
  return out
}

const idOf = (value: unknown) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined)

/** The first attachment's payload.url, for an audio or an image only (a sticker is an image carrying a sticker_id, and is not read) */
function messengerMedia(message: Json, type: string): InboundMedia | undefined {
  if (!(READABLE_MEDIA_TYPES as readonly string[]).includes(type)) return undefined
  const attachment = list(message.attachments)[0]
  const payload = attachment && isObject(attachment.payload) ? attachment.payload : {}
  const url = text(payload.url)
  return url ? { url } : undefined
}

/** A Messenger message's type: its first attachment's (a sticker is an image carrying a sticker_id), or text */
function messengerType(message: Json): string {
  const attachment = list(message.attachments)[0]
  if (!attachment) return 'text'
  const payload = isObject(attachment.payload) ? attachment.payload : {}
  if ('sticker_id' in payload) return 'sticker'
  return text(attachment.type) ?? 'unsupported'
}

/**
 * AN INSTAGRAM COMMENT, WITH ITS CONTENT. For processing only, under the same
 * rule as the other inbound types: the commenter's id, username and text are
 * what the reply path needs and what the log must never carry.
 *
 * Only the `comments` field. `mentions` (comments on OTHER people's media
 * that tag the account) and `live_comments` are never comments here: a
 * clinic does not reply under a stranger's post, on any switch.
 *
 * The comment's id is `comment_id` in Meta's Unified-login example and `id`
 * in what Instagram actually delivered to us (2026-11-04): both are read.
 */
export type InboundInstagramComment = {
  /** The Instagram account the comment is on: the channel's external_id */
  accountId: string
  commentId: string
  /** Set when the comment answers another comment */
  parentId?: string
  mediaId?: string
  mediaProductType?: string
  /** Present on an ad's comments */
  adId?: string
  /** The commenter's Instagram-scoped id, and username (public, as it shows under the post) */
  from: { id: string; username?: string }
  text?: string
}

export function inboundInstagramComments(payload: unknown): InboundInstagramComment[] {
  const body = isObject(payload) ? payload : {}
  if (text(body.object) !== 'instagram') return []
  const out: InboundInstagramComment[] = []
  for (const entry of list(body.entry)) {
    const accountId = text(entry.id)
    if (!accountId) continue
    for (const change of entryChanges(entry)) {
      if (text(change.field) !== 'comments') continue
      const value = isObject(change.value) ? change.value : {}
      const from = isObject(value.from) ? value.from : {}
      const fromId = idOf(from.id)
      const commentId = text(value.comment_id) ?? text(value.id)
      if (!commentId || !fromId) continue
      const media = isObject(value.media) ? value.media : {}
      const parentId = text(value.parent_id)
      const mediaId = text(media.id) ?? text(value.media_id)
      const mediaProductType = text(media.media_product_type)
      const adId = text(media.ad_id)
      const username = text(from.username)
      const commentText = text(value.text)
      out.push({
        accountId,
        commentId,
        ...(parentId ? { parentId } : {}),
        ...(mediaId ? { mediaId } : {}),
        ...(mediaProductType ? { mediaProductType } : {}),
        ...(adId ? { adId } : {}),
        from: { id: fromId, ...(username ? { username } : {}) },
        ...(commentText !== undefined ? { text: commentText } : {}),
      })
    }
  }
  return out
}

/**
 * A FACEBOOK PAGE COMMENT, WITH ITS CONTENT. For processing only, under the
 * same rule as the other inbound types: the commenter's id, name and text are
 * what the reply path needs and what the log must never carry.
 *
 * The Page's `feed` field carries far more than comments: posts, statuses,
 * photos, videos, shares, reactions, likes, visitor posts, ratings, mentions,
 * and every comment's edits, removals, hides and unhides. Only a comment
 * being ADDED is one here (item 'comment', verb 'add'); everything else stays
 * in the log (deliveryShape) and nothing acts on it. Chosen by name, so a
 * verb or item nobody has thought of is ignored, never handled by accident.
 *
 * NESTING IS NOT INSTAGRAM'S. A top-level Facebook comment's parent_id is the
 * POST id (seen on the review clinic's Page, twice, 2026-11-08/09); only a
 * reply inside a comment's thread has another comment as its parent. So
 * `parent_id` being present means nothing here: compare it with post_id.
 */
export type InboundFacebookComment = {
  /** The Page the comment is on: the channel's external_id */
  pageId: string
  commentId: string
  postId: string
  /** As Meta sent it: the post id for a top-level comment, a comment id for a reply in a thread */
  parentId?: string
  /** The commenter's page-scoped id (their Messenger PSID) and display name */
  from: { id: string; name?: string }
  text?: string
}

export function inboundFacebookComments(payload: unknown): InboundFacebookComment[] {
  const body = isObject(payload) ? payload : {}
  if (text(body.object) !== 'page') return []
  const out: InboundFacebookComment[] = []
  for (const entry of list(body.entry)) {
    const pageId = text(entry.id)
    if (!pageId) continue
    for (const change of entryChanges(entry)) {
      if (text(change.field) !== 'feed') continue
      const value = isObject(change.value) ? change.value : {}
      if (text(value.item) !== 'comment' || text(value.verb) !== 'add') continue
      const from = isObject(value.from) ? value.from : {}
      const fromId = idOf(from.id)
      const commentId = text(value.comment_id)
      const postId = text(value.post_id)
      if (!commentId || !postId || !fromId) continue
      const parentId = text(value.parent_id)
      const name = text(from.name)
      const message = text(value.message)
      out.push({
        pageId,
        commentId,
        postId,
        ...(parentId ? { parentId } : {}),
        from: { id: fromId, ...(name ? { name } : {}) },
        ...(message !== undefined ? { text: message } : {}),
      })
    }
  }
  return out
}

/**
 * THE WEBHOOK FIELD VERSIONS (Meta's App Dashboard, WhatsApp webhook fields;
 * recorded 2026-11-09, not changed): `messages` is subscribed at v26.0 while
 * every other field defaults to v27.0 (`account_update` and
 * `message_template_status_update` were subscribed at v27.0). Nothing records
 * why `messages` is on v26.0; it may simply be old. Production answers on it,
 * so moving it is its own piece of work with its own live test, never a change
 * made in passing. The parsers here read only the fields they name, so neither
 * version's extra keys reach anything.
 */

/**
 * A WhatsApp business removed our access: an `account_update` change whose
 * event is PARTNER_REMOVED, on the WABA's entry (entry.id is the WABA id; there
 * is no phone_number_id). The only way we learn a client disconnected us on
 * WhatsApp. Every other account_update event is logged (deliveryShape) and
 * nothing acts on it.
 */
export function inboundWhatsAppPartnerRemovals(payload: unknown): { wabaId: string }[] {
  const body = isObject(payload) ? payload : {}
  if (text(body.object) !== 'whatsapp_business_account') return []
  const out: { wabaId: string }[] = []
  for (const entry of list(body.entry)) {
    const wabaId = text(entry.id)
    if (!wabaId) continue
    for (const change of list(entry.changes)) {
      if (text(change.field) !== 'account_update') continue
      const value = isObject(change.value) ? change.value : {}
      if (text(value.event) === 'PARTNER_REMOVED') out.push({ wabaId })
    }
  }
  return out
}
