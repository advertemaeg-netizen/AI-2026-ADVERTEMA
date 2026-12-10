import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CommentRead, WriteResult } from '@/lib/meta/instagram-moderation'
import { GRAPH, channelCredentials } from '@/lib/meta/send'

/**
 * READING AND MODERATING FACEBOOK PAGE COMMENTS, with the Page's token.
 *
 *   state    GET    /{comment-id}?fields=is_hidden,message,from
 *   hide     POST   /{comment-id}   is_hidden=true|false  (Page comments only)
 *   edit     POST   /{comment-id}   message=…             (our own comments only)
 *   delete   DELETE /{comment-id}
 *
 * The reply is in send.ts, and whose post it is in comments.ts. Editing is
 * Facebook's alone: Instagram has no such call.
 *
 * AN EDIT ANSWERS {success}, with no id: the comment is read again under the
 * id we hold.
 *
 * WRITES ARE ATTEMPTED ONCE. LOGGED: for a write, Meta's answer (the caller);
 * for a read, only the status, codes and error message: a comment's answer
 * carries its author and text, which are never logged.
 */

const READ_TIMEOUT_MS = 3_000
const WRITE_TIMEOUT_MS = 15_000
const NO_SUCH_OBJECT = { code: 100, subcode: 33 }

type GraphError = { code?: number; error_subcode?: number; message?: string }

export async function facebookReader(supabase: SupabaseClient, channelId: string, deadline?: AbortSignal) {
  const { token, businessId } = await channelCredentials(supabase, channelId)
  const log = '[facebook/comment-state]'

  return {
    /** The channel's Page id */
    accountId: businessId,

    async comment(commentId: string): Promise<CommentRead> {
      if (!token) {
        console.warn(`${log} not_configured`, { channelId })
        return { state: 'unknown' }
      }
      const timeout = AbortSignal.timeout(READ_TIMEOUT_MS)
      try {
        const response = await fetch(`${GRAPH}/${encodeURIComponent(commentId)}?fields=is_hidden,message,from`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: deadline ? AbortSignal.any([timeout, deadline]) : timeout,
        })
        const body = (await response.json().catch(() => ({}))) as { is_hidden?: unknown; message?: unknown; from?: { id?: unknown }; error?: GraphError }
        if (!response.ok) {
          const error = body.error ?? {}
          console.warn(`${log} refused`, { channelId, status: response.status, code: error.code ?? null, error_subcode: error.error_subcode ?? null, message: error.message ?? null })
          return error.code === NO_SUCH_OBJECT.code && error.error_subcode === NO_SUCH_OBJECT.subcode ? { state: 'gone' } : { state: 'unknown' }
        }
        if (typeof body.is_hidden !== 'boolean') return { state: 'unknown' }
        return {
          state: body.is_hidden ? 'hidden' : 'visible',
          fromId: typeof body.from?.id === 'string' ? body.from.id : null,
          ...(typeof body.message === 'string' && body.message ? { message: body.message } : {}),
        }
      } catch (cause) {
        console.warn(`${log} request failed`, { channelId, cause: cause instanceof Error ? cause.name : String(cause) })
        return { state: 'unknown' }
      }
    },
  }
}

type Args = { supabase: SupabaseClient; channelId: string; commentId: string }

export function hideFacebookComment({ supabase, channelId, commentId, hide }: Args & { hide: boolean }): Promise<WriteResult> {
  return write(supabase, channelId, 'POST', commentId, { is_hidden: hide })
}

export function editFacebookComment({ supabase, channelId, commentId, body }: Args & { body: string }): Promise<WriteResult> {
  return write(supabase, channelId, 'POST', commentId, { message: body })
}

export function deleteFacebookComment({ supabase, channelId, commentId }: Args): Promise<WriteResult> {
  return write(supabase, channelId, 'DELETE', commentId)
}

/** The parameters go in the body, never the URL: a reply's text has no place in an access log */
async function write(supabase: SupabaseClient, channelId: string, method: 'POST' | 'DELETE', commentId: string, params?: Record<string, unknown>): Promise<WriteResult> {
  const { token } = await channelCredentials(supabase, channelId)
  if (!token) return { ok: false, status: null, code: null, subcode: null, response: { not_configured: 'token' } }
  try {
    const response = await fetch(`${GRAPH}/${encodeURIComponent(commentId)}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(params ? { 'Content-Type': 'application/json' } : {}) },
      ...(params ? { body: JSON.stringify(params) } : {}),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    })
    const answer = (await response.json().catch(() => ({}))) as { success?: unknown; error?: GraphError }
    return { ok: response.ok && answer.success === true, status: response.status, code: answer.error?.code ?? null, subcode: answer.error?.error_subcode ?? null, response: answer }
  } catch (cause) {
    return { ok: false, status: null, code: null, subcode: null, response: { request_failed: cause instanceof Error ? cause.name : String(cause) } }
  }
}
