import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteClientPermanently, deleteOrganizationPermanently, previewOrganizationDeletion } from '@/lib/actions/admin-delete-client'
import { getAgencyClientInvoices } from '@/lib/actions/agency-billing'
import { getAllInvoices } from '@/lib/actions/admin-subscriptions'
import { createUser, graphCalls, mockGraph, serviceClient, userClient, type TestUser } from '../harness/helpers'

/**
 * DELETING AN ORGANIZATION (admin_delete_organization): the junk agency
 * signups. Its clients go by the client path in the same transaction, its
 * accounts only if they belong to nothing else, ai_usage and invoices stay,
 * and the same things are refused as for a client.
 */

const session = { user: null as TestUser | null }
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => {
    const { userClient: asUser, serviceClient: service } = await import('../harness/helpers')
    return {
      supabase: session.user ? asUser(session.user.id) : service(),
      profile: session.user,
      organizationId: session.user?.organization_id ?? null,
      impersonation: null,
    }
  },
  isImpersonating: async () => false,
  canManage: () => true,
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('@/lib/supabase/admin', async () => {
  const { serviceClient: service } = await import('../harness/helpers')
  return {
    createAdminClient: () => {
      const real = service()
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'storage') return { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ error: null }) }) }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})

const service = serviceClient()
const tag = () => randomUUID().slice(0, 8)

beforeEach(() => {
  process.env.META_APP_ID = '999000111'
  for (const level of ['info', 'warn', 'error', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {})
  mockGraph((call) => Response.json(call.method === 'DELETE' ? { success: true } : { data: [] }))
})
afterEach(() => {
  session.user = null
  vi.restoreAllMocks()
})

async function ok<T>(query: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query
  if (error || data === null) throw new Error(`fixture: ${error?.message ?? 'no row'}`)
  return data
}
const rows = async (table: string, column: string, value: string) => ok(service.from(table).select('*').eq(column, value)) as Promise<Record<string, unknown>[]>

async function superAdmin() {
  session.user = await createUser('super_admin', null, 'super')
  return session.user
}

/** An agency with its admin, a team member, and (optionally) one client with a Facebook channel, an invoice and a ledger row */
async function agency({ withClient = false } = {}) {
  const t = tag()
  const org = await ok(service.from('organizations').insert({ name: `Agency ${t}`, slug: `a-${t}`, org_type: 'agency' }).select('id').single<{ id: string }>())
  const admin = await createUser('org_admin', org.id, 'agency admin')
  const staff = await createUser('team_member', org.id, 'staff')
  await ok(service.from('ai_usage').insert({ organization_id: org.id, operation: 'playground', model: 'm' }).select('id').single())
  let client: { id: string; name: string; channelId: string } | null = null
  if (withClient) {
    const name = `Client ${t}`
    const { id } = await ok(service.from('clients').insert({ organization_id: org.id, name, slug: `c-${t}` }).select('id').single<{ id: string }>())
    const channel = await ok(service.from('channels').insert({ client_id: id, type: 'facebook', name: 'FB', external_id: `page-${t}` }).select('id').single<{ id: string }>())
    await ok(service.from('channel_secrets').insert({ channel_id: channel.id, access_token: 'EAAG-t' }).select('channel_id').single())
    await ok(service.from('client_members').insert({ client_id: id, user_id: staff.id, role: 'team_member' }).select('id').single())
    await ok(service.from('invoices').insert({ organization_id: org.id, client_id: id, invoice_number: `INV-${t}`, amount: 25, period_start: '2030-01-01', period_end: '2030-02-01' }).select('id').single())
    client = { id, name, channelId: channel.id }
  }
  return { orgId: org.id, name: `Agency ${t}`, admin, staff, client }
}

const exists = async (table: string, column: string, value: string) => (await rows(table, column, value)).length > 0

describe('an agency with no clients (a junk signup)', () => {
  it('previews, then removes the organization and its accounts, keeping the ledger and recording it', async () => {
    const a = await agency()
    const sa = await superAdmin()

    const preview = await previewOrganizationDeletion(a.orgId)
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.plan).toMatchObject({ organization: { name: a.name, org_type: 'agency' }, protected: null, orphaned: false, clients: [], kept: { ai_usage: 1 } })
    expect(preview.plan.counts).toMatchObject({ users: 2, organizations: 1 })
    expect(await exists('organizations', 'id', a.orgId)).toBe(true)

    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [] })).toMatchObject({ ok: true, counts: { users: 2, organizations: 1 } })
    expect(await exists('organizations', 'id', a.orgId)).toBe(false)
    expect(await exists('users', 'id', a.admin.id)).toBe(false)
    expect(await exists('users', 'id', a.staff.id)).toBe(false)
    expect(await exists('ai_usage', 'organization_id', a.orgId)).toBe(true)
    const [tomb] = await rows('deleted_clients', 'organization_id', a.orgId)
    expect(tomb).toMatchObject({ kind: 'organization', client_id: null, name: a.name, deleted_by: sa.id, organization_deleted: true })
  })

  it('whose accounts were already deleted by hand previews as orphaned and still deletes', async () => {
    const a = await agency()
    for (const user of [a.admin, a.staff]) expect((await service.rpc('test_delete_auth_user', { p_id: user.id })).error).toBeNull()
    await superAdmin()
    const preview = await previewOrganizationDeletion(a.orgId)
    expect(preview.ok && preview.plan.orphaned).toBe(true)
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [] })).toMatchObject({ ok: true, counts: { users: 0 } })
    expect(await exists('organizations', 'id', a.orgId)).toBe(false)
  })

  it('keeps an account that is also a member of a client elsewhere', async () => {
    const a = await agency()
    const other = await agency({ withClient: true })
    await ok(service.from('client_members').insert({ client_id: other.client!.id, user_id: a.admin.id, role: 'client_admin' }).select('id').single())
    await superAdmin()
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [] })).toMatchObject({ ok: true, counts: { users: 1 } })
    expect((await rows('users', 'id', a.admin.id))[0]).toMatchObject({ organization_id: null })
    expect(await exists('users', 'id', a.staff.id)).toBe(false)
  })
})

describe('an agency with a client', () => {
  it('deletes the client through the client path first (Meta, its own tombstone), then the agency; invoices stay and are still listed', async () => {
    const a = await agency({ withClient: true })
    const client = a.client!
    await superAdmin()

    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [client.id] })).toMatchObject({ ok: true })
    expect(graphCalls.map((c) => c.method)).toEqual(['DELETE', 'GET'])
    expect(await exists('clients', 'id', client.id)).toBe(false)
    expect(await exists('organizations', 'id', a.orgId)).toBe(false)
    expect(await exists('users', 'id', a.admin.id)).toBe(false)
    expect(await exists('users', 'id', a.staff.id)).toBe(false)
    const tombs = await rows('deleted_clients', 'organization_id', a.orgId)
    expect(tombs.map((t) => t.kind).sort()).toEqual(['client', 'organization'])

    const listed = (await getAllInvoices()).find((invoice) => invoice.organization_id === a.orgId)
    expect(listed).toMatchObject({ client_id: client.id, amount: 25 })
  })

  it('an agency’s invoice to a deleted client is still in the agency’s own list', async () => {
    const a = await agency({ withClient: true })
    await superAdmin()
    expect(await deleteClientPermanently({ clientId: a.client!.id, confirmName: a.client!.name })).toMatchObject({ ok: true })
    session.user = a.admin
    expect(await getAgencyClientInvoices()).toEqual([expect.objectContaining({ client_id: a.client!.id, amount: 25 })])
  })

  it('is refused when the clients are not the ones the admin saw, and nothing is asked of Meta', async () => {
    const a = await agency({ withClient: true })
    await superAdmin()
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [] })).toEqual({ ok: false, error: 'clientsChanged' })
    expect(graphCalls).toHaveLength(0)
    expect(await exists('clients', 'id', a.client!.id)).toBe(true)
  })

  it('is left whole when Meta refuses', async () => {
    const a = await agency({ withClient: true })
    mockGraph(() => Response.json({ error: { code: 10 } }, { status: 403 }))
    await superAdmin()
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [a.client!.id] })).toMatchObject({ ok: false, error: 'metaNotDetached' })
    expect(await exists('organizations', 'id', a.orgId)).toBe(true)
    expect(await exists('clients', 'id', a.client!.id)).toBe(true)
  })

  it('is left whole, client included, when the organization step fails after the client was deleted', async () => {
    const a = await agency({ withClient: true })
    await superAdmin()
    expect((await service.rpc('test_pin_user', { p_id: a.admin.id, p_pinned: true })).error).toBeNull()
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [a.client!.id] })).toMatchObject({ ok: false, error: 'failed' })
    await service.rpc('test_pin_user', { p_id: a.admin.id, p_pinned: false })
    expect(await exists('clients', 'id', a.client!.id)).toBe(true)
    expect(await exists('organizations', 'id', a.orgId)).toBe(true)
    expect(await exists('deleted_clients', 'organization_id', a.orgId)).toBe(false)
  })
})

describe('what is refused', () => {
  it('anyone who is not a super admin, a wrong name, and a direct business that still has its client', async () => {
    const a = await agency()
    session.user = a.admin
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [] })).toEqual({ ok: false, error: 'forbidden' })
    await superAdmin()
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name.toUpperCase(), clientIds: [] })).toEqual({ ok: false, error: 'nameMismatch' })

    const t = tag()
    const direct = await ok(service.from('organizations').insert({ name: `D ${t}`, slug: `d-${t}`, org_type: 'direct' }).select('id').single<{ id: string }>())
    const client = await ok(service.from('clients').insert({ organization_id: direct.id, name: `D ${t}`, slug: `dc-${t}` }).select('id').single<{ id: string }>())
    expect(await deleteOrganizationPermanently({ organizationId: direct.id, confirmName: `D ${t}`, clientIds: [client.id] })).toEqual({ ok: false, error: 'directHasClient' })
    expect(await exists('clients', 'id', client.id)).toBe(true)
  })

  it('a protected organization, by the action, and by a direct delete', async () => {
    const a = await agency()
    await superAdmin()
    await ok(service.from('deletion_protections').insert({ organization_id: a.orgId, reason: 'Meta App Review: test org' }).select('id').single())
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [] })).toEqual({ ok: false, error: 'protected' })
    const direct = await service.rpc('test_error', { statement: `delete from public.organizations where id = '${a.orgId}'` })
    expect(direct.data).toContain('refused:protected')
    await service.from('deletion_protections').delete().eq('organization_id', a.orgId)
  })

  it('an organization with the review login in it', async () => {
    const a = await agency()
    await superAdmin()
    const email = `rv-${tag()}@example.com`
    await ok(service.from('users').update({ email }).eq('id', a.admin.id).select('id').single())
    await ok(service.from('deletion_protections').insert({ email, reason: 'Meta App Review: login' }).select('id').single())
    expect(await deleteOrganizationPermanently({ organizationId: a.orgId, confirmName: a.name, clientIds: [] })).toEqual({ ok: false, error: 'protected' })
    await service.from('deletion_protections').delete().eq('email', email)
  })

  it('the function is callable by the service role alone', async () => {
    const a = await agency()
    const sa = await superAdmin()
    const run = await userClient(sa.id).rpc('admin_delete_organization', { p_org_id: a.orgId, p_actor: sa.id, p_dry_run: false, p_confirm_name: a.name })
    expect(run.error).not.toBeNull()
    expect(await exists('organizations', 'id', a.orgId)).toBe(true)
  })
})
