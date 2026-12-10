import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { INSTAGRAM_GRAPH, channelCredentials } from '@/lib/meta/send'

/**
 * READING AND MODERATING INSTAGRAM COMMENTS, with the channel's token.
 *
 *   media    GET    /{ig-media-id}?fields=owner,username,permalink
 *   state    GET    /{ig-comment-id}?fields=hidden,from
 *   hide     POST   /{ig-comment-id}?hide=true|false
 *   delete   DELETE /{ig-comment-id}
 *
 * Instagram has no way to edit a comment's text. The public reply is in send.ts.
 *
 * WHOSE MEDIA. Meta returns `owner` only when the user making the query
 * created the media (IG Media reference), and `username` otherwise. Three
 * answers, by what kind of answer came back:
 *   own      the read succeeded, `owner` is there and is the channel's account;
 *   not_own  the read succeeded, `username` is there and `owner` is not: Meta's
 *            definite no;
 *   null     UNKNOWN: the read failed for any reason, or succeeded with neither,
 *            or named another account as owner (Meta's rule says it cannot).
 * Only `own` allows an automatic reply or a moderation button. Only `own` and
 * `not_own` may be kept: an unknown is asked again.
 *
 * WRITES ARE ATTEMPTED ONCE. A delete that timed out may have happened; the
 * state is read from Meta again, never assumed.
 *
 * LOGGED: for a write, Meta's answer as it came (the caller logs it). For a
 * read, only the status, the codes and Meta's error message: a comment's
 * answer carries its author, which is never logged.
 */

/** A page render waits on these */
const READ_TIMEOUT_MS = 3_000
const WRITE_TIMEOUT_MS = 15_000

export type MediaOwnership = 'own' | 'not_own' | null
export type MediaRead = { ownership: MediaOwnership; permalink: string | null }
export type CommentRead =
  /** message: the text as the platform has it now, where it is read (Facebook) */
  | { state: 'visible' | 'hidden'; fromId: string | null; message?: string }
  /** Meta says there is no such object: deleted on Instagram, as far as this token can see */
  | { state: 'gone' }
  | { state: 'unknown' }

export type WriteResult = { ok: boolean; status: number | null; code: number | null; subcode: number | null; response: unknown }

type GraphError = { code?: number; error_subcode?: number; message?: string }

/** Graph's "object does not exist, cannot be loaded due to missing permissions, or does not support this operation" */
const NO_SUCH_OBJECT = { code: 100, subcode: 33 }

/** The channel's reads, with its token loaded once. With no token or account, every answer is unknown */
export async function instagramReader(supabase: SupabaseClient, channelId: string, deadline?: AbortSignal, timeoutMs = READ_TIMEOUT_MS) {
  const { token, businessId } = await channelCredentials(supabase, channelId)

  async function get(log: string, path: string): Promise<{ ok: boolean; body: Record<string, unknown>; error: GraphError } | null> {
    if (!token) {
      console.warn(`${log} not_configured`, { channelId })
      return null
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    try {
      const response = await fetch(`${INSTAGRAM_GRAPH}/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: deadline ? AbortSignal.any([timeout, deadline]) : timeout,
      })
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown> & { error?: GraphError }
      const error = body.error ?? {}
      if (!response.ok) console.warn(`${log} refused`, { channelId, status: response.status, code: error.code ?? null, error_subcode: error.error_subcode ?? null, message: error.message ?? null })
      return { ok: response.ok, body, error }
    } catch (cause) {
      console.warn(`${log} request failed`, { channelId, cause: cause instanceof Error ? cause.name : String(cause) })
      return null
    }
  }

  return {
    /** The channel's own Instagram account id */
    accountId: businessId,

    async media(mediaId: string): Promise<MediaRead> {
      const answer = await get('[instagram/media]', `${encodeURIComponent(mediaId)}?fields=owner,username,permalink`)
      // basis: why it is not "own", so a log says whether a no was an answer or a failure
      const verdict = (ownership: MediaOwnership, basis: string) => {
        if (ownership !== 'own') console.info('[instagram/media] ownership', { channelId, mediaId, ownership: ownership ?? 'unknown', basis })
        return ownership
      }
      if (!answer?.ok || !businessId) return { ownership: verdict(null, 'read_failed'), permalink: null }
      const { owner, username, permalink } = answer.body
      const ownerId = typeof owner === 'string' ? owner : typeof (owner as { id?: unknown } | undefined)?.id === 'string' ? (owner as { id: string }).id : null
      return {
        ownership:
          owner !== undefined
            ? ownerId === businessId
              ? verdict('own', 'owner_matches')
              : verdict(null, 'owner_is_not_this_account')
            : typeof username === 'string' && username
              ? verdict('not_own', 'username_without_owner')
              : verdict(null, 'neither_owner_nor_username'),
        permalink: typeof permalink === 'string' && permalink.startsWith('https://www.instagram.com/') ? permalink : null,
      }
    },

    async comment(commentId: string): Promise<CommentRead> {
      const answer = await get('[instagram/comment]', `${encodeURIComponent(commentId)}?fields=hidden,from`)
      if (!answer) return { state: 'unknown' }
      if (!answer.ok) {
        return answer.error.code === NO_SUCH_OBJECT.code && answer.error.error_subcode === NO_SUCH_OBJECT.subcode ? { state: 'gone' } : { state: 'unknown' }
      }
      if (typeof answer.body.hidden !== 'boolean') return { state: 'unknown' }
      const from = answer.body.from as { id?: unknown } | undefined
      return { state: answer.body.hidden ? 'hidden' : 'visible', fromId: typeof from?.id === 'string' ? from.id : null }
    },
  }
}

export function hideInstagramComment({ supabase, channelId, commentId, hide }: { supabase: SupabaseClient; channelId: string; commentId: string; hide: boolean }): Promise<WriteResult> {
  return write(supabase, channelId, 'POST', `${encodeURIComponent(commentId)}?hide=${hide}`)
}

export function deleteInstagramComment({ supabase, channelId, commentId }: { supabase: SupabaseClient; channelId: string; commentId: string }): Promise<WriteResult> {
  return write(supabase, channelId, 'DELETE', encodeURIComponent(commentId))
}

async function write(supabase: SupabaseClient, channelId: string, method: 'POST' | 'DELETE', path: string): Promise<WriteResult> {
  const { token } = await channelCredentials(supabase, channelId)
  if (!token) return { ok: false, status: null, code: null, subcode: null, response: { not_configured: 'token' } }
  try {
    const response = await fetch(`${INSTAGRAM_GRAPH}/${path}`, { method, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) })
    const body = (await response.json().catch(() => ({}))) as { success?: unknown; error?: GraphError }
    return {
      ok: response.ok && body.success === true,
      status: response.status,
      code: body.error?.code ?? null,
      subcode: body.error?.error_subcode ?? null,
      response: body,
    }
  } catch (cause) {
    return { ok: false, status: null, code: null, subcode: null, response: { request_failed: cause instanceof Error ? cause.name : String(cause) } }
  }
}
