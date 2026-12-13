/**
 * What of a refused Graph call may be written to the log: its code, subcode,
 * trace id and developer message, so a refusal can be told from another
 * without reading the response again. Never a token, never a person's id.
 */

/**
 * Graph's error.message for the log: developer text written about the request
 * (never error_user_msg, which is shown to a person). Any run of 20 or more
 * token characters (a token, a code, an app secret, `id|secret`) is replaced,
 * and it is cut at 500 characters. Ids (15 to 17 digits) stay: they are what
 * the message is about. So does a run of only lowercase letters and
 * underscores (a trailing period allowed): that is a permission's name, and
 * `pages_read_engagement` (21) was redacted out of the very message that
 * named it (2026-12-06). No token or secret is made of those alone.
 *
 * `people`: ids of persons the request was about (a PSID, an Instagram-scoped
 * id). Meta's message may repeat the id it was asked about; a person's id is
 * not logged, so each is replaced first.
 */
export function loggable(message: unknown, people: readonly string[] = []): string | null {
  if (typeof message !== 'string') return null
  let text = message
  for (const id of people) if (id) text = text.split(id).join('[id]')
  return text.replace(/[A-Za-z0-9_|.~-]{20,}/g, (run) => (/^[a-z_]+\.*$/.test(run) ? run : '[redacted]')).slice(0, 500)
}

export type GraphRefusal = { code: number | null; error_subcode: number | null; message: string | null; fbtrace_id: string | null }

/** The log's fields for the `error` object of a refused Graph answer; every field null when it is missing or of another type */
export function graphRefusal(error: unknown, people: readonly string[] = []): GraphRefusal {
  const e = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {}
  return {
    code: typeof e.code === 'number' ? e.code : null,
    error_subcode: typeof e.error_subcode === 'number' ? e.error_subcode : null,
    message: loggable(e.message, people),
    // A trace id is for Meta's support, not a secret: kept whole (the 20-character rule would blank it)
    fbtrace_id: typeof e.fbtrace_id === 'string' ? e.fbtrace_id.slice(0, 64) : null,
  }
}
