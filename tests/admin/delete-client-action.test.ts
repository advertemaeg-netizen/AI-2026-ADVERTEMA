import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteClientPermanently, previewClientDeletion } from '@/lib/actions/admin-delete-client'
import { createUser, graphCalls, mockGraph, seedClient, serviceClient, userClient, type TestUser } from '../harness/helpers'

/**
 * DELETING A CLIENT, AS THE SERVER ACTION DOES IT (src/lib/actions/admin-delete-client.ts).
 *
 * What these hold the action to:
 *   - only a super admin who is not impersonating gets anywhere
 *   - Meta comes FIRST: every Facebook / Instagram / WhatsApp channel is taken
 *     off Meta and checked, and ONE that is not stops everything before a
 *     row is touched
 *   - the typed name and a protected client are refused before Meta is asked
 *   - the files are listed before, removed after, and what could not be
 *     removed is recorded on the tombstone, not lost
 *
 * WHAT THIS DOES NOT PROVE: the test stack has no storage server (the fake
 * below stands in for it) and no Meta; the Graph calls are the ones the code
 * makes, answered by mockGraph.
 */

const TOKEN = 'EAAG-delete-client-token-never-logged'
const APP_ID = '999000111'

const session = { user: null as TestUser | null, impersonating: false }
const signInAs = (user: TestUser | null, impersonating = false) => Object.assign(session, { user, impersonating })

vi.mock('@/lib/auth/session', () => ({
  getSession: async () => {
    const { userClient: asUser, serviceClient: service } = await import('../harness/helpers')
    return { supabase: session.user ? asUser(session.user.id) : service(), profile: session.user, impersonation: null }
  },
  isImpersonating: async () => session.impersonating,
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))

/** A storage server of our own: a tree of folders and objects, and the calls made to it */
const store = {
  tree: {} as Record<string, { name: string; id: string | null }[]>,
  listError: false,
  removeError: false,
  removed: [] as string[][],
  listed: [] as string[],
}
vi.mock('@/lib/supabase/admin', async () => {
  const { serviceClient: service } = await import('../harness/helpers')
  return {
    createAdminClient: () => {
      const real = service()
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'storage') {
            return {
              from: () => ({
                list: async (folder: string) => {
                  store.listed.push(folder)
                  return store.listError ? { data: null, error: { message: 'down' } } : { data: store.tree[folder] ?? [], error: null }
                },
                remove: async (paths: string[]) => {
                  store.removed.push(paths)
                  return { data: null, error: store.removeError ? { message: 'down' } : null }
                },
              }),
            }
          }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})

const service = serviceClient()
const tag = () => randomUUID().slice(0, 8)

let output: () => string
beforeEach(() => {
  process.env.META_APP_ID = APP_ID
  Object.assign(store, { tree: {}, listError: false, removeError: false, removed: [], listed: [] })
  const spies = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
  output = () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
})
afterEach(() => {
  signInAs(null)
  vi.restoreAllMocks()
})

/** Meta answers: DELETE and GET of {id}/subscribed_apps, each by a function so a test can change one */
function meta({ del = () => Response.json({ success: true }), get = () => Response.json({ data: [] }) }: { del?: () => Response; get?: () => Response } = {}) {
  mockGraph((call) => (call.method === 'DELETE' ? del() : get()))
}
const methods = () => graphCalls.map((call) => call.method)

async function superAdmin() {
  return createUser('super_admin', null, 'super')
}

/** A direct business with a Facebook channel (token stored), a website channel, a conversation and a ledger row */
async function business() {
  const t = tag()
  const org = (await service.from('organizations').insert({ name: `Org ${t}`, slug: `org-${t}`, org_type: 'direct' }).select('id').single<{ id: string }>()).data!
  const name = `Business ${t}`
  const client = (await service.from('clients').insert({ organization_id: org.id, name, slug: `b-${t}` }).select('id').single<{ id: string }>()).data!
  const pageId = `page-${t}`
  const facebook = (await service.from('channels').insert({ client_id: client.id, type: 'facebook', name: 'FB', external_id: pageId }).select('id').single<{ id: string }>()).data!
  await service.from('channel_secrets').insert({ channel_id: facebook.id, access_token: TOKEN })
  const website = (await service.from('channels').insert({ client_id: client.id, type: 'website', name: 'Web' }).select('id').single<{ id: string }>()).data!
  await service.from('conversations').insert({ client_id: client.id, channel_id: website.id, contact_identifier: `c-${t}` })
  await service.from('ai_usage').insert({ organization_id: org.id, client_id: client.id, operation: 'chat_reply', model: 'm', prompt_tokens: 3, completion_tokens: 3 })
  const owner = await createUser('client_admin', org.id, 'owner')
  await service.from('client_members').insert({ client_id: client.id, user_id: owner.id, role: 'client_admin' })
  return { orgId: org.id, clientId: client.id, name, pageId, facebookId: facebook.id, owner }
}

const exists = async (table: string, column: string, value: string) => ((await service.from(table).select('*').eq(column, value)).data ?? []).length > 0

describe('who may ask', () => {
  it.each(['client_admin', 'org_admin', 'team_member'] as const)('a %s is refused, and nothing is asked of Meta or the database', async (role) => {
    const b = await business()
    meta()
    signInAs(await createUser(role, b.orgId, 'someone'))

    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toEqual({ ok: false, error: 'forbidden' })
    expect(await previewClientDeletion(b.clientId)).toEqual({ ok: false, error: 'forbidden' })
    expect(graphCalls).toHaveLength(0)
    expect(await exists('clients', 'id', b.clientId)).toBe(true)
  })

  it('nobody signed in is refused', async () => {
    const b = await business()
    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toEqual({ ok: false, error: 'unauthorized' })
  })

  it('a super admin who is impersonating is refused', async () => {
    const b = await business()
    signInAs(await superAdmin(), true)
    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toEqual({ ok: false, error: 'impersonating' })
    expect(await exists('clients', 'id', b.clientId)).toBe(true)
  })

  it('an id that is not a uuid is refused before the database is asked', async () => {
    signInAs(await superAdmin())
    expect(await deleteClientPermanently({ clientId: "x'; drop table clients; --", confirmName: 'x' })).toEqual({ ok: false, error: 'invalidId' })
  })
})

describe('the preview', () => {
  it('returns the plan and changes nothing', async () => {
    const b = await business()
    signInAs(await superAdmin())
    const result = await previewClientDeletion(b.clientId)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.client.name).toBe(b.name)
    expect(result.plan.counts).toMatchObject({ channels: 2, conversations: 1, users: 1, organizations: 1 })
    expect(result.plan.kept.ai_usage).toBe(1)
    expect(graphCalls).toHaveLength(0)
    expect(await exists('clients', 'id', b.clientId)).toBe(true)
  })
})

describe('an orphan', () => {
  it('previews as orphaned and is deleted by the action, Meta first, without a user to delete', async () => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    expect((await service.rpc('test_delete_auth_user', { p_id: b.owner.id })).error).toBeNull()

    const preview = await previewClientDeletion(b.clientId)
    expect(preview.ok && preview.plan.orphaned).toBe(true)
    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toMatchObject({ ok: true, counts: { users: 0, clients: 1, organizations: 1 } })
    expect(methods()).toEqual(['DELETE', 'GET'])
    expect(await exists('clients', 'id', b.clientId)).toBe(false)
    expect(await exists('organizations', 'id', b.orgId)).toBe(false)
  })
})

describe('Meta comes first', () => {
  it('takes the Page off Meta with the channel’s own token, checks it, and only then deletes', async () => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    store.tree[b.clientId] = [{ name: 'doc-1', id: null }]
    store.tree[`${b.clientId}/doc-1`] = [{ name: 'a.pdf', id: 'o1' }]

    const result = await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })
    expect(result).toMatchObject({ ok: true, storageLeft: 0 })
    if (!result.ok) return

    expect(methods()).toEqual(['DELETE', 'GET'])
    expect(graphCalls[0].url).toBe(`https://graph.facebook.com/v26.0/${b.pageId}/subscribed_apps`)
    expect(graphCalls[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(output()).not.toContain(TOKEN)

    expect(result.counts).toMatchObject({ channels: 2, channel_secrets: 1, conversations: 1, users: 1, organizations: 1, clients: 1 })
    expect(await exists('clients', 'id', b.clientId)).toBe(false)
    expect(await exists('organizations', 'id', b.orgId)).toBe(false)
    expect(await exists('users', 'id', b.owner.id)).toBe(false)
    expect(await exists('ai_usage', 'client_id', b.clientId)).toBe(true)

    // The files: found by walking the folders, removed after the commit
    expect(store.listed).toEqual([b.clientId, `${b.clientId}/doc-1`])
    expect(store.removed).toEqual([[`${b.clientId}/doc-1/a.pdf`]])
    const [tomb] = (await service.from('deleted_clients').select('*').eq('client_id', b.clientId)).data!
    expect(tomb.meta_outcomes).toEqual([{ channel_id: b.facebookId, outcome: 'unsubscribed' }])
    expect(tomb.pending_cleanup).toEqual({})
  })

  it.each([
    ['Meta refuses', { del: () => Response.json({ error: { code: 10, message: 'no' } }, { status: 403 }) }, 'refused'],
    ['Meta says yes but our app is still listed', { get: () => Response.json({ data: [{ id: APP_ID }] }) }, 'refused'],
    ['Meta says yes and the check cannot be read', { get: () => Response.json({}, { status: 500 }) }, 'unverified'],
    ['Meta does not answer', { del: () => { throw new TypeError('fetch failed') } }, 'request_failed'],
  ])('%s: nothing is deleted, and the channel is named', async (_what, answers, outcome) => {
    const b = await business()
    meta(answers)
    signInAs(await superAdmin())
    store.tree[b.clientId] = [{ name: 'a.pdf', id: 'o1' }]

    const result = await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })
    expect(result).toEqual({ ok: false, error: 'metaNotDetached', channels: [{ channelId: b.facebookId, type: 'facebook', outcome }] })

    expect(await exists('clients', 'id', b.clientId)).toBe(true)
    expect(await exists('channel_secrets', 'channel_id', b.facebookId)).toBe(true)
    expect(await exists('users', 'id', b.owner.id)).toBe(true)
    expect(await exists('deleted_clients', 'client_id', b.clientId)).toBe(false)
    expect(store.removed).toEqual([])
    expect(output()).not.toContain(TOKEN)
  })

  it('an invalid token (Meta’s 190) means the business already removed us: allowed, and recorded as already_detached', async () => {
    const b = await business()
    meta({ del: () => Response.json({ error: { code: 190, error_subcode: 460 } }, { status: 400 }) })
    signInAs(await superAdmin())

    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toMatchObject({ ok: true })
    const [tomb] = (await service.from('deleted_clients').select('meta_outcomes').eq('client_id', b.clientId)).data!
    expect(tomb.meta_outcomes).toEqual([{ channel_id: b.facebookId, outcome: 'already_detached' }])
  })

  it('a channel whose token we do not hold blocks the delete until the admin acknowledges that channel', async () => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    await service.from('channel_secrets').delete().eq('channel_id', b.facebookId)

    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toEqual({
      ok: false,
      error: 'metaNotDetached',
      channels: [{ channelId: b.facebookId, type: 'facebook', outcome: 'not_possible' }],
    })
    expect(graphCalls).toHaveLength(0)
    expect(await exists('clients', 'id', b.clientId)).toBe(true)

    // Acknowledging some other channel does not do it
    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name, acknowledgeNoToken: [randomUUID()] })).toMatchObject({ ok: false, error: 'metaNotDetached' })

    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name, acknowledgeNoToken: [b.facebookId] })).toMatchObject({ ok: true })
    const [tomb] = (await service.from('deleted_clients').select('meta_outcomes').eq('client_id', b.clientId)).data!
    expect(tomb.meta_outcomes).toEqual([{ channel_id: b.facebookId, outcome: 'acknowledged_no_token' }])
  })

  it('a Page that another channel of ours still uses is left subscribed ("kept")', async () => {
    const b = await business()
    const other = await seedClient()
    // The same Page, held by another client, paused (only one may be active)
    const twin = (await service.from('channels').insert({ client_id: other.clientId, type: 'facebook', name: 'FB', external_id: b.pageId, is_active: false }).select('id').single<{ id: string }>()).data!
    meta()
    signInAs(await superAdmin())

    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toMatchObject({ ok: true })
    expect(graphCalls).toHaveLength(0)
    expect(await exists('channels', 'id', twin.id)).toBe(true)
  })
})

describe('refused before Meta is asked', () => {
  it.each(['', 'wrong name', 'BUSINESS'])('the typed name "%s" is not the client’s name', async (typed) => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: typed || ' ' })).toEqual({ ok: false, error: 'nameMismatch' })
    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name.toUpperCase() })).toEqual({ ok: false, error: 'nameMismatch' })
    expect(graphCalls).toHaveLength(0)
    expect(await exists('clients', 'id', b.clientId)).toBe(true)
  })

  it('a protected client', async () => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    await service.from('deletion_protections').insert({ client_id: b.clientId, reason: 'Meta App Review: test' })

    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toEqual({ ok: false, error: 'protected' })
    expect(graphCalls).toHaveLength(0)
    expect(await exists('clients', 'id', b.clientId)).toBe(true)
    await service.from('deletion_protections').delete().eq('client_id', b.clientId)
  })

  it('a client that does not exist', async () => {
    signInAs(await superAdmin())
    expect(await deleteClientPermanently({ clientId: randomUUID(), confirmName: 'x' })).toEqual({ ok: false, error: 'notFound' })
  })
})

describe('files', () => {
  it('a storage listing that fails stops everything: nothing deleted, Meta already asked is the only side effect', async () => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    store.listError = true

    expect(await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })).toEqual({ ok: false, error: 'storageList' })
    expect(await exists('clients', 'id', b.clientId)).toBe(true)
    expect(await exists('deleted_clients', 'client_id', b.clientId)).toBe(false)
  })

  it('files that cannot be removed after the commit are recorded on the tombstone, and the delete still succeeds', async () => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    store.tree[b.clientId] = [{ name: 'a.pdf', id: 'o1' }, { name: 'b.pdf', id: 'o2' }]
    store.removeError = true

    const result = await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })
    expect(result).toMatchObject({ ok: true, storageLeft: 2 })
    expect(await exists('clients', 'id', b.clientId)).toBe(false)
    const [tomb] = (await service.from('deleted_clients').select('pending_cleanup').eq('client_id', b.clientId)).data!
    expect(tomb.pending_cleanup).toEqual({ storage: [`${b.clientId}/a.pdf`, `${b.clientId}/b.pdf`], reason: 'remove_failed' })
  })
})

describe('a failure inside the transaction', () => {
  it('commits nothing and reports a failure (an account that cannot be deleted)', async () => {
    const b = await business()
    meta()
    signInAs(await superAdmin())
    expect((await service.rpc('test_pin_user', { p_id: b.owner.id, p_pinned: true })).error).toBeNull()

    const result = await deleteClientPermanently({ clientId: b.clientId, confirmName: b.name })
    expect(result).toMatchObject({ ok: false, error: 'failed' })
    expect(await exists('clients', 'id', b.clientId)).toBe(true)
    expect(await exists('users', 'id', b.owner.id)).toBe(true)
    expect(await exists('channels', 'client_id', b.clientId)).toBe(true)
    expect(await exists('deleted_clients', 'client_id', b.clientId)).toBe(false)
    expect(store.removed).toEqual([])
    await service.rpc('test_pin_user', { p_id: b.owner.id, p_pinned: false })
  })
})

describe('the old way is gone', () => {
  it('a client admin deleting through the API removes nothing', async () => {
    const f = await seedClient()
    const admin = await createUser('client_admin', f.organizationId, 'admin')
    await service.from('client_members').insert({ client_id: f.clientId, user_id: admin.id, role: 'client_admin' })
    await userClient(admin.id).from('clients').delete().eq('id', f.clientId).select('id')
    expect(await exists('clients', 'id', f.clientId)).toBe(true)
  })
})
