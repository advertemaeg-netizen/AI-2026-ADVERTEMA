import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { errorForLog } from '@/lib/log'

/**
 * DISCONNECTING TAKES OUR APP OFF THE ACCOUNT (2026-11-12).
 *
 * Connecting subscribes our app to the channel's own object: the Page
 * (Facebook), the Instagram account, or the WhatsApp Business Account.
 * Until now deleting a channel deleted our row and its token and told Meta
 * nothing: the object stayed subscribed and Meta went on sending us its
 * webhooks, which we dropped. Now, before the row goes:
 *
 *   DELETE /{page-id | ig-account-id | waba-id}/subscribed_apps
 *
 * with the channel's own token, while we still hold it.
 *
 * NOT when another channel row of ours still uses that object: a Page or
 * Instagram account can be held by two clients when one is paused, and one
 * WABA can carry several numbers. Unsubscribing would cut the other off.
 *
 * NEVER BLOCKS THE DELETE (the owner: "a business that clicks disconnect
 * must always be able to disconnect"). A refusal, a timeout or a missing
 * token is logged and the channel is deleted anyway. Every outcome is one
 * line under [meta/unsubscribe] with the channel id, its type, the object id
 * (the Page, Instagram account or WABA: business ids, never a person's) and
 * Meta's status and error code, so a still-subscribed object can be found
 * later: grep the log for "[meta/unsubscribe]" with an outcome other than
 * "unsubscribed" or "kept". Never the token.
 */

/** Page and Instagram were subscribed on v26.0 (connect.ts); the WABA on v25.0 (subscription.ts) */
const GRAPH_PAGE_IG = 'https://graph.facebook.com/v26.0'
const GRAPH_WABA = 'https://graph.facebook.com/v25.0'
const TIMEOUT_MS = 10_000
const LOG = '[meta/unsubscribe]'

export type UnsubscribeOutcome =
  | 'unsubscribed'
  /** Another channel row of ours uses the same object: left subscribed */
  | 'kept'
  /** A website channel: nothing at Meta */
  | 'not_meta'
  /** No token or no object id stored: nothing could be asked */
  | 'not_possible'
  | 'refused'
  | 'request_failed'

type ChannelRow = { id: string; type: string; external_id: string | null }

export async function unsubscribeChannel(admin: SupabaseClient, channel: ChannelRow): Promise<UnsubscribeOutcome> {
  const base = { channelId: channel.id, type: channel.type }
  try {
    if (channel.type !== 'facebook' && channel.type !== 'instagram' && channel.type !== 'whatsapp') return 'not_meta'

    const { data: secret, error } = await admin
      .from('channel_secrets')
      .select('access_token, waba_id')
      .eq('channel_id', channel.id)
      .maybeSingle<{ access_token: string | null; waba_id: string | null }>()
    if (error) throw error
    const objectId = channel.type === 'whatsapp' ? secret?.waba_id ?? null : channel.external_id
    if (!secret?.access_token || !objectId) {
      console.warn(`${LOG} not_possible`, { ...base, objectId, missing: !objectId ? 'object_id' : 'token' })
      return 'not_possible'
    }

    // Another row of ours on the same object keeps it subscribed
    const others =
      channel.type === 'whatsapp'
        ? await admin.from('channel_secrets').select('channel_id', { count: 'exact', head: true }).eq('waba_id', objectId).neq('channel_id', channel.id)
        : await admin.from('channels').select('id', { count: 'exact', head: true }).eq('type', channel.type).eq('external_id', objectId).neq('id', channel.id)
    if (others.error) throw others.error
    if ((others.count ?? 0) > 0) {
      console.info(`${LOG} kept`, { ...base, objectId, otherChannels: others.count })
      return 'kept'
    }

    const graph = channel.type === 'whatsapp' ? GRAPH_WABA : GRAPH_PAGE_IG
    let response: Response
    try {
      response = await fetch(`${graph}/${encodeURIComponent(objectId)}/subscribed_apps`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${secret.access_token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (cause) {
      console.error(`${LOG} request_failed`, { ...base, objectId, cause: errorForLog(cause) })
      return 'request_failed'
    }
    const answer = (await response.json().catch(() => ({}))) as { success?: unknown; error?: { code?: unknown; error_subcode?: unknown } }
    if (response.ok && answer.success === true) {
      console.info(`${LOG} unsubscribed`, { ...base, objectId })
      return 'unsubscribed'
    }
    console.error(`${LOG} refused`, {
      ...base,
      objectId,
      status: response.status,
      code: typeof answer.error?.code === 'number' ? answer.error.code : null,
      subcode: typeof answer.error?.error_subcode === 'number' ? answer.error.error_subcode : null,
    })
    return 'refused'
  } catch (error) {
    console.error(`${LOG} request_failed`, { ...base, cause: errorForLog(error) })
    return 'request_failed'
  }
}

/**
 * DELETING A CLIENT NEEDS THE OPPOSITE OF THE ABOVE (2026-12-15).
 *
 * unsubscribeChannel never blocks, because a business that clicks
 * "disconnect" must always be able to. Deleting a client is a super admin's
 * irreversible act, and the failure it exists to prevent is Meta delivering
 * webhooks for a client that is gone, forever. So here a channel counts as
 * detached only when we can say why, and anything else stops the delete:
 *
 *   unsubscribed      DELETE answered success AND a GET of the same edge no
 *                     longer lists our app
 *   kept              another channel row of ours still uses that object
 *   already_detached  Meta says the token is invalid (code 190): the business
 *                     removed us, or the token expired, so there is nothing of
 *                     ours left to remove. Recorded as such, never as success.
 *   not_meta          a website channel
 *   not_possible      no token or object id stored: nothing could be asked
 *   refused / request_failed / unverified: Meta said no, did not answer, or
 *                     answered success but still lists our app
 *
 * Only unsubscribed, kept, already_detached and not_meta let the delete go on
 * (not_possible too, but only when the super admin acknowledged that channel).
 */
export type StrictOutcome = UnsubscribeOutcome | 'already_detached' | 'unverified'

export type StrictResult = { channelId: string; type: string; outcome: StrictOutcome; objectId: string | null; status?: number | null; code?: number | null }

type SubscribedEntry = { id?: unknown; whatsapp_business_api_data?: { id?: unknown } }

export async function unsubscribeChannelStrict(admin: SupabaseClient, channel: ChannelRow, appId = process.env.META_APP_ID): Promise<StrictResult> {
  const base = { channelId: channel.id, type: channel.type }
  const result = (outcome: StrictOutcome, objectId: string | null, extra: { status?: number | null; code?: number | null } = {}): StrictResult => {
    console.info(`${LOG} strict ${outcome}`, { ...base, objectId, ...extra })
    return { ...base, outcome, objectId, ...extra }
  }
  try {
    if (channel.type !== 'facebook' && channel.type !== 'instagram' && channel.type !== 'whatsapp') return result('not_meta', null)

    const { data: secret, error } = await admin
      .from('channel_secrets')
      .select('access_token, waba_id')
      .eq('channel_id', channel.id)
      .maybeSingle<{ access_token: string | null; waba_id: string | null }>()
    if (error) throw error
    const objectId = channel.type === 'whatsapp' ? secret?.waba_id ?? null : channel.external_id
    if (!secret?.access_token || !objectId) return result('not_possible', objectId)

    const others =
      channel.type === 'whatsapp'
        ? await admin.from('channel_secrets').select('channel_id', { count: 'exact', head: true }).eq('waba_id', objectId).neq('channel_id', channel.id)
        : await admin.from('channels').select('id', { count: 'exact', head: true }).eq('type', channel.type).eq('external_id', objectId).neq('id', channel.id)
    if (others.error) throw others.error
    if ((others.count ?? 0) > 0) return result('kept', objectId)

    const url = `${channel.type === 'whatsapp' ? GRAPH_WABA : GRAPH_PAGE_IG}/${encodeURIComponent(objectId)}/subscribed_apps`
    const headers = { Authorization: `Bearer ${secret.access_token}` }
    const ask = async (method: 'DELETE' | 'GET') => {
      try {
        const response = await fetch(url, { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
        const body = (await response.json().catch(() => ({}))) as { success?: unknown; data?: unknown; error?: { code?: unknown } }
        return { response, body, code: typeof body.error?.code === 'number' ? body.error.code : null }
      } catch (cause) {
        console.error(`${LOG} strict request_failed`, { ...base, objectId, method, cause: errorForLog(cause) })
        return null
      }
    }

    const removed = await ask('DELETE')
    if (!removed) return result('request_failed', objectId)
    if (removed.code === 190) return result('already_detached', objectId, { status: removed.response.status, code: 190 })
    if (!removed.response.ok || removed.body.success !== true) {
      return result('refused', objectId, { status: removed.response.status, code: removed.code })
    }

    // Meta said yes. The GET says whether our app is still on the object.
    if (!appId) return result('unverified', objectId)
    const read = await ask('GET')
    if (!read) return result('unverified', objectId)
    if (read.code === 190) return result('already_detached', objectId, { status: read.response.status, code: 190 })
    if (!read.response.ok || !Array.isArray(read.body.data)) return result('unverified', objectId, { status: read.response.status, code: read.code })
    const stillOurs = (read.body.data as SubscribedEntry[]).some((entry) => String(entry.whatsapp_business_api_data?.id ?? entry.id) === appId)
    return stillOurs ? result('refused', objectId, { status: read.response.status }) : result('unsubscribed', objectId)
  } catch (error) {
    console.error(`${LOG} strict request_failed`, { ...base, cause: errorForLog(error) })
    return result('request_failed', null)
  }
}
