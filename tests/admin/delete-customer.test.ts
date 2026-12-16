import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteCustomer, getProtectedOrganizations, previewCustomerDeletion } from '@/lib/actions/admin-delete-client'
import { confirmsName } from '@/lib/confirm-name'
import { createUser, mockGraph, serviceClient, type TestUser } from '../harness/helpers'

/**
 * THE CUSTOMERS LIST'S DELETE (app/[locale]/admin/_components/delete-customer-button.tsx):
 * one row is one organization; the typed name is compared as it looks; a
 * protected row says so before anyone opens it.
 */

const session = { user: null as TestUser | null }
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => ({ profile: session.user, impersonation: null }),
  isImpersonating: async () => false,
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
const files: Record<string, { name: string; id: string }[]> = {}
vi.mock('@/lib/supabase/admin', async () => {
  const { serviceClient: service } = await import('../harness/helpers')
  return {
    createAdminClient: () => {
      const real = service()
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'storage') return { from: () => ({ list: async (folder: string) => ({ data: files[folder] ?? [], error: null }), remove: async () => ({ error: null }) }) }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})

const service = serviceClient()
const tag = () => randomUUID().slice(0, 8)

beforeEach(async () => {
  for (const level of ['info', 'warn', 'error', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {})
  mockGraph((call) => Response.json(call.method === 'DELETE' ? { success: true } : { data: [] }))
  session.user = await createUser('super_admin', null, 'super')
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
const exists = async (table: string, id: string) => (await ok(service.from(table).select('id').eq('id', id))).length > 0

async function organization(type: 'agency' | 'direct', name: string) {
  const t = tag()
  const org = await ok(service.from('organizations').insert({ name, slug: `o-${t}`, org_type: type }).select('id').single<{ id: string }>())
  return { id: org.id, slug: `o-${t}` }
}
async function client(organizationId: string, name: string) {
  return (await ok(service.from('clients').insert({ organization_id: organizationId, name, slug: `c-${tag()}` }).select('id').single<{ id: string }>())).id
}

describe('the typed name, compared as it looks', () => {
  it.each([
    ['a trailing space in the stored name', 'Students', 'Students '],
    ['an invisible character at its start', 'abdullah', '​abdullah'],
    ['directional marks', 'abdullah', '‏abdul‪lah‬﻿'],
    ['a no-break space and a double space', 'Al Noor Clinic', 'Al Noor  Clinic'],
    ['hamza typed composed, stored decomposed', 'أحمد', 'أحمد'],
  ])('matches despite %s', (_what, typed, stored) => {
    expect(confirmsName(typed, stored)).toBe(true)
  })

  it('still refuses a different name, another case, and nothing at all', () => {
    expect(confirmsName('Student', 'Students')).toBe(false)
    expect(confirmsName('students', 'Students')).toBe(false)
    expect(confirmsName('Al NoorClinic', 'Al Noor Clinic')).toBe(false)
    expect(confirmsName('', 'Students')).toBe(false)
  })

  it('asks for the slug when the name has nothing visible to type', () => {
    expect(confirmsName('', '​‏', 'o-1')).toBe(false)
    expect(confirmsName('o-1', '​‏', 'o-1')).toBe(true)
  })
})

describe('a row of the customers list', () => {
  it('a direct business: previews its client, its files and accounts, then deletes by the row’s name', async () => {
    const name = `Students ${tag()} `
    const org = await organization('direct', name)
    // The client was renamed since sign-up: the row's name is what the admin sees
    const clientId = await client(org.id, `Renamed ${tag()}`)
    files[clientId] = [{ name: 'a.pdf', id: 'o1' }]

    const preview = await previewCustomerDeletion(org.id)
    expect(preview.ok && preview.preview).toMatchObject({ orgType: 'direct', files: 1, clients: [{ id: clientId }], counts: { clients: 1, organizations: 1 }, protected: null })
    expect(await exists('clients', clientId)).toBe(true)

    expect(await deleteCustomer({ organizationId: org.id, confirmName: name.trim(), clientIds: [clientId] })).toMatchObject({ ok: true })
    expect(await exists('clients', clientId)).toBe(false)
    expect(await exists('organizations', org.id)).toBe(false)
  })

  it('an agency: adds its clients’ rows up, and deletes by a name with an invisible character in it', async () => {
    const bare = `abdullah ${tag()}`
    const org = await organization('agency', `‏${bare}`)
    const ids = [await client(org.id, 'One'), await client(org.id, 'Two')]

    const preview = await previewCustomerDeletion(org.id)
    expect(preview.ok && preview.preview.counts).toMatchObject({ clients: 2, organizations: 1, bot_settings: 2 })

    expect(await deleteCustomer({ organizationId: org.id, confirmName: 'wrong', clientIds: ids })).toEqual({ ok: false, error: 'nameMismatch' })
    expect(await deleteCustomer({ organizationId: org.id, confirmName: bare, clientIds: ids })).toMatchObject({ ok: true })
    expect(await exists('organizations', org.id)).toBe(false)
  })

  it('is refused to anyone but a super admin', async () => {
    const org = await organization('agency', `A ${tag()}`)
    session.user = await createUser('org_admin', org.id, 'admin')
    expect(await previewCustomerDeletion(org.id)).toEqual({ ok: false, error: 'forbidden' })
    expect(await deleteCustomer({ organizationId: org.id, confirmName: 'x', clientIds: [] })).toEqual({ ok: false, error: 'forbidden' })
    expect(await getProtectedOrganizations()).toEqual({})
  })

  it('a protected organization, client or e-mail address is reported for its row, and refused', async () => {
    const byOrg = await organization('agency', `P1 ${tag()}`)
    const byClient = await organization('agency', `P2 ${tag()}`)
    const clientId = await client(byClient.id, 'C')
    const byEmail = await organization('agency', `P3 ${tag()}`)
    const user = await createUser('org_admin', byEmail.id, 'reviewer')
    const email = `re_view-${tag()}@example.com`
    await ok(service.from('users').update({ email }).eq('id', user.id).select('id').single())
    await ok(service.from('deletion_protections').insert([{ organization_id: byOrg.id, reason: 'r-org' }, { client_id: clientId, reason: 'r-client' }, { email: email.toUpperCase(), reason: 'r-email' }]).select('id'))

    expect(await getProtectedOrganizations()).toMatchObject({ [byOrg.id]: 'r-org', [byClient.id]: 'r-client', [byEmail.id]: 'r-email' })
    expect(await deleteCustomer({ organizationId: byClient.id, confirmName: (await ok(service.from('organizations').select('name').eq('id', byClient.id).single<{ name: string }>())).name, clientIds: [clientId] })).toEqual({ ok: false, error: 'protected' })

    await service.from('deletion_protections').delete().in('reason', ['r-org', 'r-client', 'r-email'])
  })
})
