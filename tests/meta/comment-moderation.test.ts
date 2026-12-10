import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '../../app/api/webhook/meta/route'
import { deleteComment, editReply, getComments, replyToComment, setCommentHidden } from '@/lib/actions/comments'
import { canManageClient } from '@/lib/auth/permissions'
import { createUser, flushAfter, graphCalls, mockGraph, seedClient, serviceClient, type GraphCall, type TestUser } from '../harness/helpers'

/**
 * COMMENT MODERATION FROM THE COMMENTS TAB (decided 2026-12-10). Instagram,
 * and Facebook Page comments below, which can also edit our own reply.
 *   - a manager replies, hides, unhides and deletes; each attempt is recorded
 *     with who did it and what Meta answered;
 *   - only on the account's own media: `owner` there and equal to the
 *     channel's account. Anything else: nothing offered and nothing sent,
 *     whatever the browser asks;
 *   - an answer about whose media it is is kept; a failure never is;
 *   - hide is never offered or sent for our own reply;
 *   - what was done inside Instagram shows on load (hidden, gone);
 *   - a team member, another organization and impersonation change nothing;
 *   - the automatic reply is not sent on media that is not the account's;
 *   - the log never carries the commenter's name or text.
 */

const APP_SECRET = 'app-secret-for-tests'
const TOKEN = 'EAAG-moderation-token'
const COMMENTER = '17900000000000099'
const USERNAME = 'moderated_patient'
const TEXT = 'بكام الكشف يا دكتور؟'
/** A new post for every account: the verdict is cached by post */
let MEDIA = ''

const session = { user: null as TestUser | null, impersonating: false }
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => {
    const { userClient, serviceClient: service } = await import('../harness/helpers')
    return { supabase: session.user ? userClient(session.user.id) : service(), profile: session.user, impersonation: null }
  },
  isImpersonating: async () => session.impersonating,
  canManage: (profile: { role: string }) => canManageClient(profile.role),
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))

let logged: () => string
beforeEach(() => {
  vi.stubEnv('META_VERIFY_TOKEN', 'verify-token-for-tests')
  vi.stubEnv('META_APP_SECRET', APP_SECRET)
  const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
  logged = () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
})
afterEach(() => {
  session.user = null
  session.impersonating = false
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** Instagram as these tests have it: the media's owner, each comment's state, and what the writes do to it */
const instagram = {
  owner: '' as string | null,
  ownerFails: false,
  refuses: false,
  ignoresHide: false,
  comments: new Map<string, { hidden: boolean; from: string }>(),
}

const idOf = (call: GraphCall) => new URL(call.url).pathname.split('/')[2]
const writes = () => graphCalls.filter((call) => call.method !== 'GET')

function meta() {
  mockGraph((call) => {
    const url = new URL(call.url)
    if (url.searchParams.get('fields') === 'owner,username,permalink') {
      if (instagram.ownerFails) return Response.json({ error: { code: 1 } }, { status: 500 })
      return Response.json({ username: 'clinic', ...(instagram.owner ? { owner: { id: instagram.owner } } : {}) })
    }
    if (url.pathname.endsWith('/messages')) return Response.json({ recipient_id: '526000111', message_id: `m_${crypto.randomUUID()}` })
    if (instagram.refuses && call.method !== 'GET') return Response.json({ error: { code: 10, error_subcode: 2207, message: 'Not allowed' } }, { status: 400 })
    if (url.pathname.endsWith('/replies')) {
      const id = `${Date.now()}${Math.floor(Math.random() * 1e6)}`
      instagram.comments.set(id, { hidden: false, from: instagram.owner! })
      return Response.json({ id })
    }
    const comment = instagram.comments.get(idOf(call))
    if (!comment) return Response.json({ error: { code: 100, error_subcode: 33, message: 'Unsupported get request' } }, { status: 400 })
    if (call.method === 'GET') return Response.json({ hidden: comment.hidden, from: { id: comment.from, username: USERNAME } })
    if (call.method === 'DELETE') instagram.comments.delete(idOf(call))
    else if (!instagram.ignoresHide) comment.hidden = url.searchParams.get('hide') === 'true'
    return Response.json({ success: true })
  })
}

async function deliverComment(accountId: string) {
  const id = `1800${crypto.randomUUID().replace(/\D/g, '').slice(0, 12)}`
  instagram.comments.set(id, { hidden: false, from: COMMENTER })
  const value = { from: { id: COMMENTER, username: USERNAME }, id, media: { id: MEDIA, media_product_type: 'FEED' }, text: TEXT }
  const body = JSON.stringify({ object: 'instagram', entry: [{ id: accountId, time: 1792569600, changes: [{ field: 'comments', value }] }] })
  const request = new NextRequest('https://app.mudrik-ai.com/api/webhook/meta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
    body,
  })
  expect((await POST(request)).status).toBe(200)
  await flushAfter()
  return id
}

/** One comment, answered automatically, with the organization's admin signed in */
async function commented({ owner = 'self', ownerFails = false }: { owner?: 'self' | 'absent' | 'another'; ownerFails?: boolean } = {}) {
  const seeded = await seedClient()
  const service = serviceClient()
  MEDIA = `1799${crypto.randomUUID().replace(/\D/g, '').slice(0, 12)}`
  const accountId = `1784${crypto.randomUUID().replace(/\D/g, '').slice(0, 12)}`
  const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: 'instagram', name: 'Instagram', external_id: accountId }).select('id').single<{ id: string }>()
  if (error) throw error
  await service.from('channel_secrets').insert({ channel_id: channel.id, access_token: TOKEN })
  await service.from('channels').update({ comment_replies_enabled: true }).eq('id', channel.id)
  Object.assign(instagram, { owner: owner === 'self' ? accountId : owner === 'another' ? '17840000000000000' : null, ownerFails, refuses: false, ignoresHide: false })
  instagram.comments.clear()
  meta()
  const commentId = await deliverComment(accountId)
  const admin = await createUser('org_admin', seeded.organizationId, 'مدير')
  session.user = admin
  graphCalls.length = 0
  const load = async () => (await getComments({ clientId: seeded.clientId }))[0]
  const actions = async () => {
    const { data, error: readError } = await service.from('meta_comment_actions').select('actor_id, comment_id, action, ok, response').eq('client_id', seeded.clientId).order('created_at')
    if (readError) throw readError
    return data
  }
  const cached = async () => (await service.from('meta_post_authors').select('page_owned').eq('post_id', MEDIA).eq('channel_id', channel.id)).data
  return { ...seeded, service, admin, commentId, channelId: channel.id, accountId, load, actions, cached }
}

describe('a manager moderates an Instagram comment', () => {
  it('hides, unhides and deletes it, each recorded with who and Meta’s answer, and the row says how it stands', async () => {
    const { clientId, admin, commentId, load, actions } = await commented()
    const { id } = await load()

    expect(await setCommentHidden(clientId, id, true)).toEqual({ ok: true })
    expect(writes()[0]).toMatchObject({ method: 'POST', url: `https://graph.facebook.com/v26.0/${commentId}?hide=true` })
    expect(await load()).toMatchObject({ state: 'hidden', can: { reply: false, hide: true, delete: true } })

    expect(await setCommentHidden(clientId, id, false)).toEqual({ ok: true })
    expect(await load()).toMatchObject({ state: 'visible' })

    expect(await deleteComment(clientId, id)).toEqual({ ok: true })
    expect(writes().at(-1)).toMatchObject({ method: 'DELETE', url: `https://graph.facebook.com/v26.0/${commentId}` })
    expect(await load()).toMatchObject({ state: 'deleted', text: TEXT, can: { reply: false, hide: false, delete: false } })
    expect(await deleteComment(clientId, id)).toEqual({ ok: false, error: 'notFound' })

    const recorded = await actions()
    expect(recorded.map((row) => row.action)).toEqual(['hide', 'unhide', 'delete'])
    expect(recorded.every((row) => row.actor_id === admin.id && row.comment_id === commentId && row.ok)).toBe(true)
    expect(recorded[2].response).toEqual({ success: true })
    expect(logged()).not.toContain(USERNAME)
    expect(logged()).not.toContain(TEXT)
  })

  it('replies in public with the text typed, shows it under the comment, and deletes it; hide is never possible on it', async () => {
    const { clientId, service, admin, commentId, load, actions } = await commented()
    const { id, replies } = await load()
    expect(replies).toHaveLength(1)

    expect(await replyToComment(clientId, id, '  أهلاً بحضرتك  ')).toEqual({ ok: true })
    expect(writes().at(-1)).toMatchObject({ url: `https://graph.facebook.com/v26.0/${commentId}/replies`, body: { message: 'أهلاً بحضرتك' } })
    const typed = (await load()).replies[1]
    expect(typed).toMatchObject({ text: 'أهلاً بحضرتك', state: 'visible', canDelete: true })
    const { data: row } = await service.from('messages').select('role, sender_id').eq('id', typed.id).single()
    expect(row).toEqual({ role: 'agent', sender_id: admin.id })

    const before = writes().length
    expect(await setCommentHidden(clientId, typed.id, true)).toEqual({ ok: false, error: 'ownComment' })
    expect(writes()).toHaveLength(before)

    expect(await deleteComment(clientId, typed.id)).toEqual({ ok: true })
    expect((await load()).replies.map((reply) => reply.state)).toEqual(['visible', 'deleted'])
    expect((await actions()).map((entry) => entry.action)).toEqual(['reply', 'delete'])
  })

  it('refuses an empty or over-long reply before Instagram is asked', async () => {
    const { clientId, load } = await commented()
    const { id } = await load()
    graphCalls.length = 0
    expect(await replyToComment(clientId, id, '   ')).toEqual({ ok: false, error: 'validation' })
    expect(await replyToComment(clientId, id, 'ب'.repeat(501))).toEqual({ ok: false, error: 'validation' })
    expect(graphCalls).toHaveLength(0)
  })

  it('a refusal changes nothing here, and is recorded with its subcode', async () => {
    const { clientId, load, actions } = await commented()
    const { id } = await load()
    instagram.refuses = true
    expect(await deleteComment(clientId, id)).toEqual({ ok: false, error: 'refused' })
    expect(await load()).toMatchObject({ state: 'visible' })
    const [entry] = await actions()
    expect(entry).toMatchObject({ action: 'delete', ok: false, response: { error: { code: 10, error_subcode: 2207 } } })
    expect(logged()).toContain('2207')
  })

  it('a hide Instagram accepts without effect is said so', async () => {
    const { clientId, load } = await commented()
    const { id } = await load()
    instagram.ignoresHide = true
    expect(await setCommentHidden(clientId, id, true)).toEqual({ ok: false, error: 'noEffect' })
    expect(await load()).toMatchObject({ state: 'visible' })
  })
})

describe('what was done inside Instagram shows on load', () => {
  it('hidden there reads hidden; removed there reads gone, with nothing offered', async () => {
    const { commentId, load } = await commented()
    instagram.comments.get(commentId)!.hidden = true
    expect(await load()).toMatchObject({ state: 'hidden' })
    instagram.comments.delete(commentId)
    expect(await load()).toMatchObject({ state: 'gone', can: { reply: false, hide: false, delete: false } })
  })
})

describe('fail closed on whose media it is', () => {
  it.each([
    ['absent', 'notOwnPost'],
    ['another', 'ownershipUnknown'],
  ] as const)('owner %s: no automatic reply, nothing offered, nothing sent', async (owner, error) => {
    const { clientId, load, actions } = await commented({ owner })
    const comment = await load()
    expect(comment).toMatchObject({ replies: [], privateReplySent: false, can: { reply: false, hide: false, delete: false } })
    graphCalls.length = 0
    expect(await deleteComment(clientId, comment.id)).toEqual({ ok: false, error })
    expect(await setCommentHidden(clientId, comment.id, true)).toEqual({ ok: false, error })
    expect(await replyToComment(clientId, comment.id, 'أهلاً')).toEqual({ ok: false, error })
    expect(writes()).toHaveLength(0)
    expect(await actions()).toEqual([])
  })

  it('an owner that cannot be read is unknown: nothing offered, nothing sent', async () => {
    const { clientId, load } = await commented()
    instagram.ownerFails = true
    const comment = await load()
    expect(comment.can).toEqual({ reply: false, hide: false, delete: false })
    expect(await deleteComment(clientId, comment.id)).toEqual({ ok: false, error: 'ownershipUnknown' })
    expect(writes()).toHaveLength(0)
  })
})

describe('what is kept about whose media it is', () => {
  const mediaReads = () => graphCalls.filter((call) => call.url.includes('?fields=owner'))

  it.each([
    ['self', true],
    ['absent', false],
  ] as const)('an answer (owner %s) is kept, and the next comment on the post does not ask again', async (owner, owned) => {
    const { accountId, cached } = await commented({ owner })
    expect(await cached()).toEqual([{ page_owned: owned }])
    graphCalls.length = 0
    await deliverComment(accountId)
    expect(mediaReads()).toHaveLength(0)
  })

  it('a failed read is not kept: no automatic reply then, and the next comment asks again and is answered', async () => {
    const { accountId, cached, load } = await commented({ ownerFails: true })
    expect(await cached()).toEqual([])
    instagram.ownerFails = false
    expect(await load()).toMatchObject({ replies: [], privateReplySent: false })
    expect(logged()).toContain('read_failed')
    expect(logged()).toContain('post_unchecked')

    graphCalls.length = 0
    await deliverComment(accountId)
    expect(mediaReads()).toHaveLength(1)
    expect(await cached()).toEqual([{ page_owned: true }])
    expect(writes().some((call) => call.url.endsWith('/replies'))).toBe(true)
  })

  it('another account named as owner is not kept either', async () => {
    const { cached } = await commented({ owner: 'another' })
    expect(await cached()).toEqual([])
    expect(logged()).toContain('owner_is_not_this_account')
  })
})

describe('who may moderate', () => {
  it('not a team member, not another organization, not while impersonating', async () => {
    const { clientId, organizationId, service, load } = await commented()
    const { id } = await load()
    graphCalls.length = 0

    session.impersonating = true
    expect(await deleteComment(clientId, id)).toEqual({ ok: false, error: 'impersonating' })
    session.impersonating = false

    const member = await createUser('team_member', organizationId, 'عضو')
    await service.from('client_members').insert({ client_id: clientId, user_id: member.id, role: 'team_member' })
    session.user = member
    expect(await deleteComment(clientId, id)).toEqual({ ok: false, error: 'forbidden' })

    const other = await seedClient()
    session.user = await createUser('org_admin', other.organizationId, 'غريب')
    expect(await deleteComment(clientId, id)).toEqual({ ok: false, error: 'notFound' })
    // Their own client with our row's id: the row is not that client's
    expect(await deleteComment(other.clientId, id)).toEqual({ ok: false, error: 'notFound' })
    expect(graphCalls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Facebook Page comments

/** The Page as these tests have it: the post's author, each comment, and what the writes do to it */
const page = {
  author: '' as string | null,
  authorFails: false,
  ignoresEdit: false,
  comments: new Map<string, { is_hidden: boolean; message: string; from: string }>(),
}

function facebook(pageId: string, postId: string) {
  mockGraph((call) => {
    const url = new URL(call.url)
    const id = url.pathname.split('/')[2]
    if (url.searchParams.get('fields') === 'from' && id === postId) {
      if (page.authorFails) return Response.json({ error: { code: 1 } }, { status: 500 })
      return Response.json(page.author ? { from: { id: page.author } } : { id: postId })
    }
    if (url.pathname.endsWith('/comments')) {
      const replyId = `${postId}_${Math.floor(Math.random() * 1e9)}`
      page.comments.set(replyId, { is_hidden: false, message: String(call.body.message), from: pageId })
      return Response.json({ id: replyId })
    }
    const comment = page.comments.get(id)
    if (!comment) return Response.json({ error: { code: 100, error_subcode: 33 } }, { status: 400 })
    if (call.method === 'GET') return Response.json({ is_hidden: comment.is_hidden, message: comment.message, from: { id: comment.from } })
    if (call.method === 'DELETE') page.comments.delete(id)
    else if (typeof call.body.is_hidden === 'boolean') comment.is_hidden = call.body.is_hidden
    else if (!page.ignoresEdit) comment.message = String(call.body.message)
    return Response.json({ success: true })
  })
}

/** A visitor's top-level comment on a Page post (its parent is the post), and the automatic reply under it */
async function pageComment({ author = 'page', authorFails = false }: { author?: 'page' | 'another' | 'absent'; authorFails?: boolean } = {}) {
  const seeded = await seedClient()
  const service = serviceClient()
  const digits = () => crypto.randomUUID().replace(/\D/g, '').slice(0, 12)
  const pageId = `9${digits()}`
  const postId = `${pageId}_${digits()}`
  const commentId = `${postId}_1`
  const autoId = `${postId}_2`
  const { data: channel, error } = await service.from('channels').insert({ client_id: seeded.clientId, type: 'facebook', name: 'Page', external_id: pageId }).select('id').single<{ id: string }>()
  if (error) throw error
  await service.from('channel_secrets').insert({ channel_id: channel.id, access_token: TOKEN })
  const { data: thread } = await service.from('conversations').insert({ client_id: seeded.clientId, channel_id: channel.id, contact_identifier: COMMENTER, contact_name: USERNAME, thread: 'comments', status: 'new', auto_reply_enabled: false }).select('id').single<{ id: string }>()
  await service.from('messages').insert({ conversation_id: thread!.id, role: 'user', content: TEXT, metadata: { transport: 'facebook', comment: { commentId, postId, parentId: postId } } })
  await service.from('messages').insert({ conversation_id: thread!.id, role: 'assistant', content: 'أهلاً بحضرتك', metadata: { transport: 'facebook', commentReply: { commentId, postId, replyId: autoId } } })
  Object.assign(page, { author: author === 'page' ? pageId : author === 'another' ? '777' : null, authorFails, ignoresEdit: false })
  page.comments.clear()
  page.comments.set(commentId, { is_hidden: false, message: TEXT, from: COMMENTER })
  page.comments.set(autoId, { is_hidden: false, message: 'أهلاً بحضرتك', from: pageId })
  facebook(pageId, postId)
  session.user = await createUser('org_admin', seeded.organizationId, 'مدير')
  graphCalls.length = 0
  const load = async () => (await getComments({ clientId: seeded.clientId }))[0]
  const actions = async () => (await service.from('meta_comment_actions').select('action, ok, comment_id').eq('client_id', seeded.clientId).order('created_at')).data!
  const cached = async () => (await service.from('meta_post_authors').select('page_owned').eq('post_id', postId)).data
  return { ...seeded, service, commentId, autoId, load, actions, cached }
}

describe('a manager moderates a Facebook Page comment', () => {
  it('replies, edits that reply under the same id, hides and unhides the comment, deletes the reply', async () => {
    const { clientId, service, commentId, load, actions } = await pageComment()
    const first = await load()
    expect(first).toMatchObject({ state: 'visible', can: { reply: true, hide: true, delete: true } })
    expect(first.replies[0]).toMatchObject({ canEdit: true, canDelete: true })

    expect(await replyToComment(clientId, first.id, 'تحت أمرك')).toEqual({ ok: true })
    expect(writes().at(-1)).toMatchObject({ method: 'POST', url: `https://graph.facebook.com/v25.0/${commentId}/comments`, body: { message: 'تحت أمرك' } })
    const typed = (await load()).replies[1]
    const { data: stored } = await service.from('messages').select('metadata').eq('id', typed.id).single<{ metadata: { commentReply: { replyId: string } } }>()
    const replyId = stored!.metadata.commentReply.replyId

    expect(await editReply(clientId, typed.id, 'تحت أمرك يا فندم')).toEqual({ ok: true })
    expect(writes().at(-1)).toMatchObject({ method: 'POST', url: `https://graph.facebook.com/v25.0/${replyId}`, body: { message: 'تحت أمرك يا فندم' } })
    const { data: edited } = await service.from('messages').select('content, metadata').eq('id', typed.id).single<{ content: string; metadata: { commentReply: { replyId: string } } }>()
    expect(edited).toMatchObject({ content: 'تحت أمرك يا فندم', metadata: { commentReply: { replyId } } })
    expect((await load()).replies[1]).toMatchObject({ text: 'تحت أمرك يا فندم', state: 'visible' })

    expect(await setCommentHidden(clientId, first.id, true)).toEqual({ ok: true })
    expect(writes().at(-1)).toMatchObject({ url: `https://graph.facebook.com/v25.0/${commentId}`, body: { is_hidden: true } })
    expect(await load()).toMatchObject({ state: 'hidden' })
    expect(await setCommentHidden(clientId, first.id, false)).toEqual({ ok: true })

    expect(await deleteComment(clientId, typed.id)).toEqual({ ok: true })
    expect(writes().at(-1)).toMatchObject({ method: 'DELETE', url: `https://graph.facebook.com/v25.0/${replyId}` })
    expect((await load()).replies[1]).toMatchObject({ state: 'deleted', canEdit: false, canDelete: false })

    expect((await actions()).map((row) => [row.action, row.ok])).toEqual([['reply', true], ['edit', true], ['hide', true], ['unhide', true], ['delete', true]])
    expect(logged()).not.toContain(USERNAME)
    expect(logged()).not.toContain(TEXT)
  })

  it('never edits a visitor’s comment, and never hides our own reply', async () => {
    const { clientId, load, actions } = await pageComment()
    const comment = await load()
    graphCalls.length = 0
    expect(await editReply(clientId, comment.id, 'كلام آخر')).toEqual({ ok: false, error: 'validation' })
    expect(await setCommentHidden(clientId, comment.replies[0].id, true)).toEqual({ ok: false, error: 'ownComment' })
    expect(graphCalls).toHaveLength(0)
    expect(await actions()).toEqual([])
  })

  it('shows what was changed inside Facebook: an edit, then a removal', async () => {
    const { autoId, load } = await pageComment()
    page.comments.get(autoId)!.message = 'عدّلناه من فيسبوك'
    expect((await load()).replies[0]).toMatchObject({ text: 'عدّلناه من فيسبوك', state: 'visible' })
    page.comments.delete(autoId)
    expect((await load()).replies[0]).toMatchObject({ state: 'gone', canEdit: false, canDelete: false })
  })

  it('an edit Facebook accepts without effect is said so, and the row keeps its text', async () => {
    const { clientId, load } = await pageComment()
    page.ignoresEdit = true
    expect(await editReply(clientId, (await load()).replies[0].id, 'نص جديد')).toEqual({ ok: false, error: 'noEffect' })
    expect((await load()).replies[0].text).toBe('أهلاً بحضرتك')
  })

  it('another author’s post: nothing offered or sent, and the answer is kept', async () => {
    const { clientId, load, cached } = await pageComment({ author: 'another' })
    const comment = await load()
    expect(comment.can).toEqual({ reply: false, hide: false, delete: false })
    expect(comment.replies[0]).toMatchObject({ canEdit: false, canDelete: false })
    expect(await deleteComment(clientId, comment.id)).toEqual({ ok: false, error: 'notOwnPost' })
    expect(writes()).toHaveLength(0)
    expect(await cached()).toEqual([{ page_owned: false }])
  })

  it.each([
    ['a failed read', { authorFails: true }, 'read_failed'],
    ['an answer with no author', { author: 'absent' }, 'no_author_in_answer'],
  ] as const)('%s is unknown: nothing offered or sent, nothing kept', async (_name, options, basis) => {
    const { clientId, load, cached } = await pageComment(options)
    const comment = await load()
    expect(comment.can).toEqual({ reply: false, hide: false, delete: false })
    expect(await deleteComment(clientId, comment.id)).toEqual({ ok: false, error: 'ownershipUnknown' })
    expect(writes()).toHaveLength(0)
    expect(await cached()).toEqual([])
    expect(logged()).toContain(basis)
  })
})

describe('Instagram has no edit', () => {
  it('none is offered on our reply, and none is sent', async () => {
    const { clientId, load } = await commented()
    const comment = await load()
    expect(comment.replies[0]).toMatchObject({ canEdit: false, canDelete: true })
    graphCalls.length = 0
    expect(await editReply(clientId, comment.replies[0].id, 'نص جديد')).toEqual({ ok: false, error: 'validation' })
    expect(graphCalls).toHaveLength(0)
  })
})
