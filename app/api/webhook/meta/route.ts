import { after, type NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { handleFacebookComment, handleInstagramComment, type CommentDisposition } from '@/lib/meta/comments'
import { handleInboundInstagramEvent, handleInboundMessengerEvent, handleInboundWhatsAppMessage, isLive, noteAdReferral, type HandlerProgress, type InboundChannel } from '@/lib/meta/inbound'
import { applyWhatsAppStatus, type StatusDisposition } from '@/lib/meta/delivery'
import { pauseRemovedWaba } from '@/lib/meta/whatsapp-removal'
import { claimMessages, completeMessages, releaseMessages, type MessageClaim } from '@/lib/meta/processed'
import {
  CHANNEL_TYPE,
  deliveryShape,
  droppedMessagingEvents,
  inboundAdReferrals,
  inboundFacebookComments,
  inboundInstagramComments,
  inboundInstagramEvents,
  inboundMessengerEvents,
  inboundWhatsAppMessages,
  inboundWhatsAppPartnerRemovals,
  inboundWhatsAppStatuses,
  signatureDigest,
  signatureMatches,
  type DeliveryShape,
} from '@/lib/meta/webhook'
import { errorForLog } from '@/lib/log'

/**
 * Meta's webhook: WhatsApp, Messenger and Instagram deliveries. The GET is
 * the subscription handshake; the POST verifies the signature, answers 200,
 * and after the response claims every inbound message id once, answers each
 * new WhatsApp, Messenger and Instagram message through the one reply
 * pipeline (and tells the Page's echoes apart: ours, or a person's at the
 * clinic), and logs
 * the shape of the delivery: never its text or its sender.
 *
 * It lives on the app's host, https://app.mudrik-ai.com/api/webhook/meta. The
 * site's hosts answer every /api path with a 307 to that host
 * (src/site/host-routing.ts), and Meta's verification call doesn't follow it.
 * On the app's host the proxy passes /api through before any locale or auth
 * logic (tests/meta/webhook.test.ts holds both). Meta calls as nobody, so
 * there is no session here: the GET is checked by the verify token, the POST
 * by its signature.
 */

/** The subscription handshake: hub.challenge back as plain text when the token is ours */
export function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams
  const ours = process.env.META_VERIFY_TOKEN
  const token = params.get('hub.verify_token')
  const challenge = params.get('hub.challenge')

  if (!ours) console.error('[webhook/meta] META_VERIFY_TOKEN is not set: verification refused')
  if (!ours || params.get('hub.mode') !== 'subscribe' || token !== ours || challenge === null) {
    return new Response('Forbidden', { status: 403 })
  }
  return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } })
}

export async function POST(request: NextRequest) {
  const appSecret = process.env.META_APP_SECRET
  if (!appSecret) {
    // Meta retries a non-200, so these come back until the variable is set
    console.error('[webhook/meta] META_APP_SECRET is not set: delivery refused')
    return new Response('Not configured', { status: 503 })
  }

  // Unsigned or malformed: refused before the body is read
  const digest = signatureDigest(request.headers.get('x-hub-signature-256'))
  if (!digest) return new Response('Unauthorized', { status: 401 })

  // The signature covers the raw bytes, so they are read as bytes and parsed
  // only once they are proven to be Meta's
  const raw = Buffer.from(await request.arrayBuffer())
  if (!signatureMatches(raw, digest, appSecret)) {
    console.warn('[webhook/meta] signature mismatch: delivery refused')
    return new Response('Unauthorized', { status: 401 })
  }

  // 200 now, the work after: Meta's timeout is short and the model is not,
  // and it retries anything slow or non-200. Safe here because the container
  // is long-running: after() work is not cut off with the response. If
  // processing throws it is caught inside and never becomes a non-200: the
  // 200 has already gone.
  after(() => processDelivery(raw))
  return new Response(null, { status: 200 })
}

/** The referral shapes this process has logged: once per channel and kind is enough to read one */
const referralShapesLogged = new Set<string>()

/** What became of each inbound message id in a delivery */
/** 'failed': the handler threw after it had written or sent something, and the claim stays. 'released': it threw before, and the claim was given back */
type Disposition = 'new' | 'duplicate' | 'unmapped' | 'unclaimed' | 'inactive' | 'reaction' | 'not_text' | 'answered' | 'echo_ours' | 'echo_agent' | 'story_mention' | 'failed' | 'released'

async function processDelivery(raw: Buffer) {
  try {
    let payload: unknown
    try {
      payload = JSON.parse(raw.toString('utf8'))
    } catch {
      console.warn('[webhook/meta] signed delivery is not JSON', { bytes: raw.length })
      return
    }
    // The test secret, while it is set (src/lib/meta/webhook.ts says why it exists and when it goes)
    const shape = deliveryShape(payload, { idHashSecret: process.env.META_TEST_ID_HASH_SECRET || undefined })
    const supabase = createAdminClient()
    const clients = await clientsFor(supabase, shape)

    // IDEMPOTENCY FIRST: every inbound message id is claimed before anything
    // acts on it. A duplicate is logged and nothing more happens to it; a
    // message with no channel of ours cannot be claimed (the row needs the
    // channel) and nothing could act on it either. If the claim itself
    // fails, nothing acts: an unclaimed message may already have been
    // answered. The claimed rows are closed at the end (completed_at): one
    // left open is a message a crash swallowed, and the count of those is
    // how that is seen.
    const inbound: MessageClaim[] = []
    const messages: Record<string, Disposition> = {}
    // Messenger's and Instagram's events are claimed by the parsed events,
    // which include the account's echoes and the reactions: all are acted
    // on, so all are claimed
    const messaging = shape.channel === 'messenger' ? inboundMessengerEvents(payload) : shape.channel === 'instagram' ? inboundInstagramEvents(payload) : []
    // What the parser left out, one line each: the reason and the channel type, nothing else
    // (droppedMessagingEvents). Counted from the log, next to the delivery line's outcomes
    for (const reason of droppedMessagingEvents(payload)) console.info('[webhook/meta] drop', JSON.stringify({ reason, channel: shape.channel }))
    for (const event of messaging) {
      const mapped = clients[event.pageId]
      if (typeof mapped !== 'object') {
        messages[event.claimId] = 'unmapped'
        continue
      }
      inbound.push({ messageId: event.claimId, channelId: mapped.channelId })
      messages[event.claimId] = 'unclaimed'
    }
    for (const entry of shape.channel === 'whatsapp' ? shape.entries : []) {
      const mapped = entry.businessId ? clients[entry.businessId] : undefined
      for (const event of entry.events) {
        if (event.kind !== 'message' || !event.messageId || event.echo) continue
        if (typeof mapped !== 'object') {
          messages[event.messageId] = 'unmapped'
          continue
        }
        inbound.push({ messageId: event.messageId, channelId: mapped.channelId })
        messages[event.messageId] = 'unclaimed'
      }
    }
    let fresh = new Set<string>()
    try {
      fresh = await claimMessages(supabase, inbound)
      for (const claim of inbound) messages[claim.messageId] = fresh.has(claim.messageId) ? 'new' : 'duplicate'
    } catch (error) {
      console.error('[webhook/meta] claiming the delivery failed; nothing acted on', errorForLog(error))
    }

    // THE REPLY: each new WhatsApp message, in order: a text through the one
    // pipeline, anything else stored as what it is and answered once.
    // A failure on one message is logged and the next is still answered; its
    // row is closed either way, so the retry Meta sends is a duplicate (a
    // dropped reply is the trade insert-first makes, and it is findable).
    for (const message of inboundWhatsAppMessages(payload)) {
      if (!fresh.has(message.messageId)) continue
      const mapped = clients[message.businessId]
      if (typeof mapped !== 'object') continue
      const progress: HandlerProgress = { touched: false }
      try {
        const result = await handleInboundWhatsAppMessage({ supabase, channel: mapped.channel, message, progress })
        messages[message.messageId] = result.kind
      } catch (error) {
        console.error('[webhook/meta] answering a message failed', { channelId: mapped.channelId, messageId: message.messageId, error: errorForLog(error) })
        messages[message.messageId] = await afterFailure(supabase, fresh, message.messageId, progress, mapped.channelId)
      }
    }

    // WHATSAPP STATUSES: a message we sent that WhatsApp accepted and then
    // could not deliver (the closed window above all) is marked failed on its
    // row, so the inbox does not show it as sent (src/lib/meta/delivery.ts).
    // Not claimed: applying a failure twice changes nothing.
    const statuses: Record<string, StatusDisposition | 'unmapped' | 'failed'> = {}
    for (const status of inboundWhatsAppStatuses(payload)) {
      if (status.status !== 'failed') continue
      const mapped = clients[status.businessId]
      if (typeof mapped !== 'object') {
        statuses[status.messageId] = 'unmapped'
        continue
      }
      try {
        statuses[status.messageId] = await applyWhatsAppStatus(supabase, mapped.channelId, status)
      } catch (error) {
        statuses[status.messageId] = 'failed'
        console.error('[webhook/meta] applying a status failed', { channelId: mapped.channelId, messageId: status.messageId, error: errorForLog(error) })
      }
    }

    // WHATSAPP: A BUSINESS REMOVED OUR ACCESS (account_update, PARTNER_REMOVED).
    // Its channels are paused and say why. Not claimed: pausing twice changes nothing.
    const removals: Record<string, number | 'failed'> = {}
    for (const { wabaId } of inboundWhatsAppPartnerRemovals(payload)) {
      try {
        removals[wabaId] = await pauseRemovedWaba(supabase, wabaId)
      } catch (error) {
        removals[wabaId] = 'failed'
        console.error('[webhook/meta] pausing a removed WABA failed', { wabaId, error: errorForLog(error) })
      }
    }

    // MESSENGER AND INSTAGRAM: each new message answered, each echo told
    // apart (ours or a person's, by the ids we recorded), each reaction
    // stored, in order. A failure on one is logged and the next is still
    // handled, as for WhatsApp.
    const handle = shape.channel === 'instagram' ? handleInboundInstagramEvent : handleInboundMessengerEvent
    for (const event of messaging) {
      if (!fresh.has(event.claimId)) continue
      const mapped = clients[event.pageId]
      if (typeof mapped !== 'object') continue
      const progress: HandlerProgress = { touched: false }
      try {
        const result = await handle({ supabase, channel: mapped.channel, event, progress })
        messages[event.claimId] = result.kind
      } catch (error) {
        console.error(`[webhook/meta] handling a ${shape.channel} event failed`, { channelId: mapped.channelId, messageId: event.claimId, error: errorForLog(error) })
        messages[event.claimId] = await afterFailure(supabase, fresh, event.claimId, progress, mapped.channelId)
      }
    }

    // AN AD STARTED THE CONVERSATION (inboundAdReferrals): marked on the conversation, after its
    // message was handled so the conversation exists. Captured only. The referral's shape is
    // logged once per kind by this process: key names and types, never a value
    for (const referral of inboundAdReferrals(payload)) {
      const mapped = clients[referral.pageId]
      if (typeof mapped !== 'object') continue
      const kind = `${shape.channel}:${referral.kind}`
      if (!referralShapesLogged.has(kind)) {
        referralShapesLogged.add(kind)
        console.info('[webhook/meta] ad referral', JSON.stringify({ channel: shape.channel, kind: referral.kind, shape: referral.shape }))
      }
      await noteAdReferral(supabase, mapped.channelId, referral.from)
    }

    // COMMENTS, Instagram's and the Facebook Page's: each claimed in
    // meta_comment_replies by the handler, before anything acts
    // (src/lib/meta/comments.ts holds the order, the same for both). The
    // client's switch is read there: off, nothing is stored or claimed.
    const comments: Record<string, CommentDisposition['kind'] | 'unmapped' | 'failed'> = {}
    const incoming = [
      ...inboundInstagramComments(payload).map((comment) => ({ accountId: comment.accountId, commentId: comment.commentId, handle: (channel: InboundChannel) => handleInstagramComment({ supabase, channel, comment }) })),
      ...inboundFacebookComments(payload).map((comment) => ({ accountId: comment.pageId, commentId: comment.commentId, handle: (channel: InboundChannel) => handleFacebookComment({ supabase, channel, comment }) })),
    ]
    for (const comment of incoming) {
      const mapped = clients[comment.accountId]
      if (typeof mapped !== 'object') {
        comments[comment.commentId] = 'unmapped'
        continue
      }
      try {
        const result = await comment.handle(mapped.channel)
        comments[comment.commentId] = result.kind
      } catch (error) {
        comments[comment.commentId] = 'failed'
        console.error('[webhook/meta] handling a comment failed', { channelId: mapped.channelId, commentId: comment.commentId, error: errorForLog(error) })
      }
    }

    console.info(
      '[webhook/meta]',
      JSON.stringify({ ...shape, clients: loggable(clients), messages, ...(Object.keys(statuses).length ? { statuses } : {}), ...(Object.keys(removals).length ? { removals } : {}), ...(Object.keys(comments).length ? { comments } : {}) })
    )

    try {
      await completeMessages(supabase, fresh)
    } catch (error) {
      console.error('[webhook/meta] closing the processed rows failed; they will count as swallowed', errorForLog(error))
    }
  } catch (error) {
    console.error('[webhook/meta] processing the delivery failed', errorForLog(error))
  }
}

/**
 * A HANDLER THREW. If it had written or sent nothing for this message id
 * (HandlerProgress), its claim is given back, so a redelivery of the same id
 * is handled as new instead of dropped as a duplicate, and the id leaves
 * `fresh` so nothing closes a row that is gone. Otherwise the claim stays:
 * something reached the conversation or the customer, and a second run could
 * answer twice. A release that itself fails leaves the claim, as before.
 */
async function afterFailure(supabase: ReturnType<typeof createAdminClient>, fresh: Set<string>, messageId: string, progress: HandlerProgress, channelId: string): Promise<'failed' | 'released'> {
  if (progress.touched) return 'failed'
  try {
    await releaseMessages(supabase, [messageId])
    fresh.delete(messageId)
    return 'released'
  } catch (error) {
    console.error('[webhook/meta] releasing a failed message’s claim failed; it stays claimed', { channelId, messageId, error: errorForLog(error) })
    return 'failed'
  }
}

type Mapped = { clientId: string; channelId: string; channel: InboundChannel }

/** The log's view of the mapping: ids, and whether the channel is live by the same test the handlers apply (isLive) */
function loggable(clients: Record<string, Mapped | string>) {
  return Object.fromEntries(
    Object.entries(clients).map(([id, value]) => [
      id,
      typeof value === 'object' ? { clientId: value.clientId, channelId: value.channelId, live: isLive(value.channel) } : value,
    ])
  )
}

/**
 * Which of our channels each business id belongs to, when one is set up
 * with it as external_id. Rows are read with their state (is_active, the
 * client's and organization's), and WHEN TWO CHANNELS CARRY THE SAME ID THE
 * ACTIVE ONE IS CHOSEN: a deactivated row must never be the one a lookup
 * picks (the placeholder channel of 2026-10-02 next to the live one). An
 * inactive-only match is still mapped, as inactive, so the delivery is
 * logged as such rather than as unknown.
 */
async function clientsFor(supabase: ReturnType<typeof createAdminClient>, shape: DeliveryShape): Promise<Record<string, Mapped | string>> {
  const type = CHANNEL_TYPE[shape.channel]
  const ids = [...new Set(shape.entries.flatMap((entry) => (entry.businessId ? [entry.businessId] : [])))]
  if (!type || ids.length === 0) return {}

  const { data, error } = await supabase
    .from('channels')
    .select('id, client_id, external_id, is_active, comment_replies_enabled, clients(name, industry, description, status, organizations(is_active))')
    .eq('type', type)
    .in('external_id', ids)
    .order('is_active', { ascending: false })
    .returns<(InboundChannel & { external_id: string })[]>()
  if (error) {
    console.error('[webhook/meta] looking up the channel failed', errorForLog(error))
    return Object.fromEntries(ids.map((id) => [id, 'lookup failed']))
  }
  return Object.fromEntries(
    ids.map((id) => {
      // Ordered active first above; find() takes the first
      const channel = data.find((row) => row.external_id === id)
      return [id, channel ? { clientId: channel.client_id, channelId: channel.id, channel } : 'unmapped']
    })
  )
}
