import 'server-only'

/**
 * CONNECTING A PAGE AND AN INSTAGRAM ACCOUNT: Facebook Login for Business,
 * one configuration, one callback (.scratch/messenger-instagram-design.md §12).
 *
 * What the token tells us, proven on real logins (runs 1–4b, 2026-11-05):
 *
 *   - THE LIST IS /{system-user}/assigned_pages, with the wider fields: the
 *     Page, its tasks, its Page token and its linked Instagram account in one
 *     call. /me/accounts is NOT complete: for an Instagram-only grant in
 *     DEUTSCHHACK it returned {"data": []}, minutes apart, while
 *     assigned_pages returned the Page and both the Page and the Instagram
 *     account were readable (2026-11-05; in Mudrik Sandbox the same grant
 *     shape listed the Page in both, cause unknown). /me/accounts stays in
 *     the union as a second witness: one call, and it costs nothing to be
 *     wrong about. Neither list ever reached outside the grant (an unpicked
 *     Page in the same portfolio appeared in neither).
 *   - The grant holds every account EVER granted to the app's system user in that
 *     business, not the current pick (grants accumulate; Meta's own dialog
 *     pre-ticks them as "Previously shared"). Nothing in it tells a new grant
 *     from an old one. So the clinic picks, after the return, in our picker.
 *   - An Instagram account arrives through its linked Page, and granting the
 *     Instagram account alone carries that Page with it, with a working Page
 *     token, although the clinic never offered the Page and cannot see it in
 *     its own access list on Meta.
 *   - A Page the clinic granted carries `tasks`; a Page carried in by its
 *     Instagram account has NO `tasks` field, in both lists (Page B over five
 *     runs; confirmed on Page A, an independent Page, 2026-11-05).
 *
 * THE RULE: we connect only what the clinic offered. A Page is offered for
 * Messenger only when it carries `tasks` including MESSAGING. A missing field
 * is absence, never "unknown", and there is no fallback that offers it: if
 * Meta stops sending `tasks`, every Page looks un-offered and the picker
 * offers no Messenger at all. Under-offering is the safe direction, and it is
 * the whole argument for building on an undocumented field. When the two
 * lists both show a Page, it is offered only if BOTH show MESSAGING.
 *
 * Every page of both lists is read, by cursor. A list longer than we read is
 * a failure, never a quiet truncation: a shorter list than reality is how the
 * right account goes missing.
 *
 * Tokens travel in the Authorization header or a POST body, never a query
 * string. Paging follows `paging.cursors.after` with the header token; a
 * `paging.next` URL (it carries the token) is never fetched or logged.
 * Logged: ids, statuses, error codes. Never a token or a code.
 */

// A DEBT TO UNIFY (send.ts): WhatsApp and Messenger sending are on v25.0; the connect calls are on v26.0, as the Instagram ones
const GRAPH = 'https://graph.facebook.com/v26.0'
const DIALOG = 'https://www.facebook.com/v26.0/dialog/oauth'
const TIMEOUT_MS = 15_000
/** Pages of results read per list at most (100 Pages each); a grant with more is refused, not cut short */
const MAX_PAGES = 10
const PAGE_FIELDS_QUERY = 'id,name,tasks,access_token,instagram_business_account{id,username}'

/** The configuration's permissions (1018979181243946): all must be granted */
export const REQUIRED_SCOPES = [
  'pages_show_list',
  'pages_manage_metadata',
  'pages_messaging',
  // The public reply under a Page comment, as the Page (POST /{comment-id}/comments).
  // Added 2026-11-09, before any clinic was live: the configuration must ask for it
  // first, or no login can grant it and every connect is refused
  'pages_manage_engagement',
  'pages_read_user_content',
  'instagram_basic',
  'instagram_manage_messages',
] as const

/** What each channel type subscribes to. Page: proven 2026-11-04 (echoes and reactions carry staff replies) */
export const PAGE_FIELDS = ['feed', 'messages', 'message_echoes', 'message_reactions'] as const
/** Instagram: proven 2026-11-04 and 2026-11-05 */
export const INSTAGRAM_FIELDS = ['messages', 'comments'] as const
/**
 * The fields a connect cannot go on without. A Page: `messages` (inbound) and
 * `message_echoes` (a person's reply from the Page inbox: without it the bot
 * can answer over staff, and nothing says so). An Instagram account:
 * `messages`. The rest (feed, comments, reactions) are logged when missing,
 * not refused: the comments path fails closed on its own.
 */
export const PAGE_ESSENTIAL_FIELDS = ['messages', 'message_echoes'] as const
export const INSTAGRAM_ESSENTIAL_FIELDS = ['messages'] as const

/** A Page as the grant shows it. `tasks` null when the field is absent */
export type PageGrant = {
  id: string
  name: string
  tasks: string[] | null
  pageToken: string | null
  instagram: { id: string; username: string | null } | null
  /** Which lists showed it, for the log */
  seenIn: ('assigned' | 'accounts')[]
}

/** One choice in the picker: a Page, and what of it may be connected. No token */
export type ConnectOption = {
  pageId: string
  pageName: string
  /** The clinic granted this Page itself (tasks with MESSAGING): Messenger may be offered */
  messenger: boolean
  instagram: { id: string; username: string | null } | null
}

/**
 * Whether the clinic offered this Page itself. `tasks` absent, not an array,
 * empty, or without MESSAGING: not offered. Never inferred any other way.
 */
export function pageOffered(tasks: unknown): boolean {
  return Array.isArray(tasks) && tasks.includes('MESSAGING')
}

/**
 * The picker's choices from what the token can see. A Page carried in by its
 * Instagram account is a choice only for that Instagram account; a Page with
 * neither an offer nor an Instagram account is not a choice at all.
 */
export function connectOptions(pages: PageGrant[]): ConnectOption[] {
  return pages.flatMap((page) => {
    const messenger = pageOffered(page.tasks)
    if (!messenger && !page.instagram) return []
    return [{ pageId: page.id, pageName: page.name, messenger, instagram: page.instagram }]
  })
}

/** The login dialog for our configuration */
export function dialogUrl({ appId, configId, redirectUri, state }: { appId: string; configId: string; redirectUri: string; state: string }) {
  const url = new URL(DIALOG)
  url.searchParams.set('client_id', appId)
  url.searchParams.set('config_id', configId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('state', state)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('override_default_response_type', 'true')
  return url.toString()
}

/** `subcode` and `message` are Graph's error_subcode and error.message, the message cleaned by `loggable` */
type Answer = { ok: true; body: Record<string, unknown> } | { ok: false; status: number | null; code: number | null; subcode?: number | null; message?: string | null }

/**
 * Graph's error.message for the log: developer text written about the request
 * (never error_user_msg, which is shown to a person). Any run of 20 or more
 * token characters (a token, a code, an app secret, `id|secret`) is replaced,
 * and it is cut at 500 characters. Ids (15 to 17 digits) stay: they are what
 * the message is about. So does a run of only lowercase letters and
 * underscores (a trailing period allowed): that is a permission's name, and
 * `pages_read_engagement` (21) was redacted out of the very message that
 * named it (2026-12-06). No token or secret is made of those alone.
 */
function loggable(message: unknown): string | null {
  if (typeof message !== 'string') return null
  return message.replace(/[A-Za-z0-9_|.~-]{20,}/g, (run) => (/^[a-z_]+\.*$/.test(run) ? run : '[redacted]')).slice(0, 500)
}

async function call(path: string, init: { token?: string; form?: Record<string, string>; query?: Record<string, string> } = {}): Promise<Answer> {
  const url = new URL(`${GRAPH}/${path}`)
  for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, value)
  let response: Response
  try {
    response = await fetch(url, {
      method: init.form ? 'POST' : 'GET',
      headers: {
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        ...(init.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: init.form ? new URLSearchParams(init.form).toString() : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    return { ok: false, status: null, code: null }
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown> & { error?: { code?: unknown } }
  if (!response.ok || body.error) {
    const code = typeof body.error?.code === 'number' ? body.error.code : null
    const error = body.error as { error_subcode?: unknown; message?: unknown } | undefined
    const subcode = typeof error?.error_subcode === 'number' ? error.error_subcode : null
    return { ok: false, status: response.status, code, subcode, message: loggable(error?.message) }
  }
  return { ok: true, body }
}

/** The connect's Graph call, for the WhatsApp connect (src/lib/meta/whatsapp-connect.ts): tokens in a header or a body, never a URL */
export const connectGraph = call

function failed(log: string, answer: Extract<Answer, { ok: false }>, extra: Record<string, unknown> = {}) {
  console.warn(`[meta/connect] ${log}`, { status: answer.status, code: answer.code, subcode: answer.subcode ?? null, message: answer.message ?? null, ...extra })
}

/**
 * Callback step 3: the code for the system-user token, server to server, with
 * the identical redirect_uri. The secret and the code go in a POST body.
 *
 * redirectUri null: a code from the JavaScript SDK's popup (WhatsApp's
 * Embedded Signup), which Meta's Tech Provider guide exchanges with
 * client_id, client_secret and code only. If Meta ever refuses that with
 * 36008 ("Error validating verification code"), the redirect_uri is the
 * first thing to try (2026-11-09).
 */
export async function exchangeCode({ code, redirectUri, appId, appSecret }: { code: string; redirectUri: string | null; appId: string; appSecret: string }): Promise<string | null> {
  const answer = await call('oauth/access_token', {
    form: { client_id: appId, client_secret: appSecret, ...(redirectUri !== null ? { redirect_uri: redirectUri } : {}), code },
  })
  if (!answer.ok) {
    failed('code exchange refused', answer)
    return null
  }
  return typeof answer.body.access_token === 'string' && answer.body.access_token ? answer.body.access_token : null
}

/** ok: the token's assets per permission, from granular_scopes (Meta's ids; empty when it names none) */
export type TokenCheck = { kind: 'ok'; targets: Record<string, string[]> } | { kind: 'invalid' } | { kind: 'missingPermission'; missing: string[] } | { kind: 'failed' }

/**
 * Callback step 4: the token is valid, is ours, is a system user's, and holds
 * every permission the configuration asks for (a clinic can switch one off in
 * Meta's dialog). debug_token takes the token as input_token: it goes in a
 * POST body with method=GET, never the query string; our app token in the
 * header.
 */
export async function checkToken({
  token,
  appId,
  appSecret,
  required = REQUIRED_SCOPES,
}: {
  token: string
  appId: string
  appSecret: string
  /** The configuration's permissions: the Page and Instagram one's unless given (WhatsApp's is its own) */
  required?: readonly string[]
}): Promise<TokenCheck> {
  const answer = await call('debug_token', { token: `${appId}|${appSecret}`, form: { method: 'GET', input_token: token } })
  if (!answer.ok) {
    failed('debug_token refused', answer)
    return { kind: 'failed' }
  }
  const data = (answer.body.data ?? {}) as { is_valid?: unknown; app_id?: unknown; type?: unknown; scopes?: unknown; granular_scopes?: unknown }
  if (data.is_valid !== true || String(data.app_id) !== appId || data.type !== 'SYSTEM_USER') {
    console.warn('[meta/connect] token rejected', { isValid: data.is_valid, appMatches: String(data.app_id) === appId, type: data.type })
    return { kind: 'invalid' }
  }
  const scopes = Array.isArray(data.scopes) ? (data.scopes as unknown[]).filter((s): s is string => typeof s === 'string') : []
  const missing = required.filter((scope) => !scopes.includes(scope))
  if (missing.length > 0) {
    console.warn('[meta/connect] permissions missing', { missing })
    return { kind: 'missingPermission', missing }
  }
  const targets: Record<string, string[]> = {}
  for (const grant of Array.isArray(data.granular_scopes) ? (data.granular_scopes as { scope?: unknown; target_ids?: unknown }[]) : []) {
    if (typeof grant.scope !== 'string') continue
    targets[grant.scope] = Array.isArray(grant.target_ids) ? grant.target_ids.filter((id): id is string => typeof id === 'string') : []
  }
  return { kind: 'ok', targets }
}

type RawPage = {
  id?: unknown
  name?: unknown
  tasks?: unknown
  access_token?: unknown
  instagram_business_account?: { id?: unknown; username?: unknown }
}

function parsePage(raw: RawPage, source: 'assigned' | 'accounts'): PageGrant | null {
  if (typeof raw.id !== 'string') return null
  const ig = raw.instagram_business_account
  return {
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name : raw.id,
    // Absent stays absent: only an array is tasks
    tasks: Array.isArray(raw.tasks) ? raw.tasks.filter((t): t is string => typeof t === 'string') : null,
    pageToken: typeof raw.access_token === 'string' && raw.access_token ? raw.access_token : null,
    instagram: ig && typeof ig.id === 'string' ? { id: ig.id, username: typeof ig.username === 'string' ? ig.username : null } : null,
    seenIn: [source],
  }
}

type ListRead = { ok: true; pages: PageGrant[] } | { ok: false; reason: 'refused' | 'truncated' }

/** Every page of one list, by cursor. More than MAX_PAGES pages is a failure, not a shorter list */
async function readList(path: string, token: string, source: 'assigned' | 'accounts'): Promise<ListRead> {
  const pages: PageGrant[] = []
  let after: string | null = null
  for (let read = 0; read < MAX_PAGES; read += 1) {
    const query: Record<string, string> = { fields: PAGE_FIELDS_QUERY, limit: '100' }
    if (after) query.after = after
    const answer = await call(path, { token, query })
    if (!answer.ok) {
      failed(`${source} refused`, answer, { read })
      return { ok: false, reason: 'refused' }
    }
    for (const raw of Array.isArray(answer.body.data) ? (answer.body.data as RawPage[]) : []) {
      const page = parsePage(raw, source)
      if (page) pages.push(page)
    }
    // The cursor, never paging.next: that URL carries the token
    const paging = answer.body.paging as { cursors?: { after?: unknown }; next?: unknown } | undefined
    const cursor = typeof paging?.cursors?.after === 'string' ? paging.cursors.after : null
    if (!cursor || !paging?.next) return { ok: true, pages }
    after = cursor
  }
  console.warn('[meta/connect] list longer than read: refused, not cut short', { source, pages: pages.length })
  return { ok: false, reason: 'truncated' }
}

export type GrantRead =
  | { ok: true; pages: PageGrant[]; assigned: number; accounts: number; disagree: string[] }
  | { ok: false; reason: 'no_system_user' | 'assigned_refused' | 'assigned_truncated' | 'accounts_refused' | 'accounts_truncated' }

/**
 * Every Page the grant reaches: the union of assigned_pages and /me/accounts,
 * each read to the end. For a Page both show, the offer stands only if both
 * show MESSAGING (any disagreement offers less), and its token and Instagram
 * link come from assigned_pages. Either list failing fails the read: a
 * partial view would hide an account and say "nothing to connect".
 */
export async function readGrant(token: string): Promise<GrantRead> {
  const me = await call('me', { token, query: { fields: 'id' } })
  const systemUserId = me.ok && typeof me.body.id === 'string' ? me.body.id : null
  if (!systemUserId) {
    if (!me.ok) failed('me refused', me)
    return { ok: false, reason: 'no_system_user' }
  }
  const assigned = await readList(`${systemUserId}/assigned_pages`, token, 'assigned')
  if (!assigned.ok) return { ok: false, reason: assigned.reason === 'refused' ? 'assigned_refused' : 'assigned_truncated' }
  const accounts = await readList('me/accounts', token, 'accounts')
  if (!accounts.ok) return { ok: false, reason: accounts.reason === 'refused' ? 'accounts_refused' : 'accounts_truncated' }

  const byId = new Map<string, PageGrant>()
  const disagree: string[] = []
  for (const page of assigned.pages) if (!byId.has(page.id)) byId.set(page.id, page)
  for (const page of accounts.pages) {
    const known = byId.get(page.id)
    if (!known) {
      byId.set(page.id, page)
      continue
    }
    known.seenIn.push('accounts')
    // Both must offer it; otherwise it takes the reading that does not
    if (pageOffered(known.tasks) !== pageOffered(page.tasks)) {
      disagree.push(page.id)
      if (!pageOffered(page.tasks)) known.tasks = page.tasks
    }
    known.pageToken ??= page.pageToken
    known.instagram ??= page.instagram
  }
  return { ok: true, pages: [...byId.values()], assigned: assigned.pages.length, accounts: accounts.pages.length, disagree }
}

/**
 * Checked just now, where a token is stored and nowhere else: we never save a
 * token Meta has not just vouched for.
 *
 * A PAGE TOKEN is checked with debug_token, not by reading the Page: Meta
 * refuses the read of a Page node without pages_read_engagement, which the
 * configuration does not ask for (2026-12-06). debug_token needs no user
 * permission (our app token asks).
 *   What it proves: Meta says, now, that the token is valid, was issued to
 *   our app, and is a Page token for exactly this Page id (profile_id).
 *   What it no longer proves: that the token can DO anything on the Page.
 *   The old read was a working call; this is Meta's description of the
 *   token. A valid Page token without messaging rights, or for a Page Meta
 *   has restricted, passes here. The first call that uses the token is
 *   subscribe() right after: subscribed_apps POST then GET.
 *
 * ANY OTHER TOKEN (an Instagram account's: the system user's token) is
 * checked as before: it must read the account's node. debug_token has no
 * profile_id for it to match against the Instagram id.
 */
export async function verifyAccess({ objectId, token }: { objectId: string; token: string }): Promise<boolean> {
  const appId = process.env.META_APP_ID
  const appSecret = process.env.META_APP_SECRET
  if (!appId || !appSecret) {
    console.warn('[meta/connect] cannot verify a token: META_APP_ID or META_APP_SECRET unset', { objectId })
    return false
  }
  const debug = await call('debug_token', { token: `${appId}|${appSecret}`, form: { method: 'GET', input_token: token } })
  if (!debug.ok) {
    failed('debug_token refused for a token about to be stored', debug, { objectId })
    return false
  }
  const data = (debug.body.data ?? {}) as { is_valid?: unknown; app_id?: unknown; type?: unknown; profile_id?: unknown }
  if (data.type === 'PAGE') {
    if (data.is_valid === true && String(data.app_id) === appId && String(data.profile_id) === objectId) return true
    console.warn('[meta/connect] Page token rejected', { objectId, isValid: data.is_valid, appMatches: String(data.app_id) === appId, profileMatches: String(data.profile_id) === objectId })
    return false
  }

  const answer = await call(objectId, { token, query: { fields: 'id' } })
  if (answer.ok && String(answer.body.id) === objectId) return true
  if (!answer.ok) failed('token did not read its account', answer, { objectId })
  else console.warn('[meta/connect] token read another account', { objectId })
  return false
}

export type SubscribeResult = { kind: 'subscribed'; missing: string[] } | { kind: 'failed'; step: 'subscribe' | 'read'; status: number | null; code: number | null }

/**
 * Callback step 5: POST then GET {id}/subscribed_apps. The GET is the check:
 * it must list every essential field (a missing other one is logged and
 * returned in `missing`). A Page answers with one entry per app (ours by
 * id); an Instagram account with its subscription to the calling app.
 */
export async function subscribe({ objectId, token, fields, essential = fields, appId }: { objectId: string; token: string; fields: readonly string[]; essential?: readonly string[]; appId: string }): Promise<SubscribeResult> {
  const post = await call(`${objectId}/subscribed_apps`, { token, form: { subscribed_fields: fields.join(',') } })
  if (!post.ok || post.body.success !== true) {
    const status = post.ok ? null : post.status
    const code = post.ok ? null : post.code
    console.warn('[meta/connect] subscribe refused', { objectId, status, code })
    return { kind: 'failed', step: 'subscribe', status, code }
  }
  const read = await call(`${objectId}/subscribed_apps`, { token })
  if (!read.ok) {
    failed('subscribed_apps read refused', read, { objectId })
    return { kind: 'failed', step: 'read', status: read.status, code: read.code }
  }
  const entries = (Array.isArray(read.body.data) ? read.body.data : [read.body]) as { id?: unknown; subscribed_fields?: unknown }[]
  const ours = entries.find((entry) => String(entry.id) === appId) ?? (entries.length === 1 && entries[0].id === undefined ? entries[0] : undefined)
  const subscribed = Array.isArray(ours?.subscribed_fields) ? (ours.subscribed_fields as unknown[]) : []
  const missing = fields.filter((field) => !subscribed.includes(field))
  if (missing.some((field) => essential.includes(field))) {
    console.warn('[meta/connect] subscription incomplete', { objectId, missing })
    return { kind: 'failed', step: 'read', status: null, code: null }
  }
  if (missing.length > 0) console.warn('[meta/connect] subscription without non-essential fields', { objectId, missing })
  console.info('[meta/connect] subscribed', { objectId, fields })
  return { kind: 'subscribed', missing }
}

/**
 * Callback step 6, Instagram: whether messages can be read at all. #200 is
 * the account owner's switch ("Allow access to Instagram messages in Inbox",
 * on the linked Page) being off: comments work, messages are blocked.
 */
export async function instagramMessagesBlocked({ igId, token }: { igId: string; token: string }): Promise<boolean | null> {
  const answer = await call(`${igId}/conversations`, { token, query: { platform: 'instagram', limit: '1' } })
  if (answer.ok) return false
  if (answer.code === 200) return true
  failed('conversations check failed', answer, { igId })
  return null
}
