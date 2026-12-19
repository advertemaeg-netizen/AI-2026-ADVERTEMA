import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { signJwt } from '../harness/jwt'
import { createUser, seedClient, serviceClient, userClient, type TestUser } from '../harness/helpers'

/**
 * DELETING A CLIENT, IN THE DATABASE (20261123100000_delete_client.sql).
 *
 * admin_delete_client is one transaction. These tests hold it to what was
 * asked: a dry run that writes nothing and says what a delete would remove,
 * a real run that removes exactly that (the plan's counts and the rows
 * actually deleted agree, table by table), a ledger (ai_usage) that keeps its
 * rows, accounts deleted only by the rule agreed on 2026-12-15, every refusal
 * leaving everything where it was, and nobody able to delete a client through
 * the API.
 */

const service = serviceClient()
const tag = () => randomUUID().slice(0, 8)

type Plan = {
  client: { id: string; name: string }
  organization: { id: string; delete: boolean; other_clients: number }
  protected: string | null
  orphaned: boolean
  counts: Record<string, number>
  kept: { ai_usage: number; invoices: number }
  users: { id: string; role: string; action: 'delete' | 'detach'; reason: string | null }[]
  channels: { id: string; type: string }[]
}

async function ok<T>(query: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query
  if (error || data === null) throw new Error(`fixture: ${error?.message ?? 'no row'}`)
  return data
}

async function superAdmin(): Promise<TestUser> {
  return createUser('super_admin', null, 'super')
}

const call = (clientId: string, actor: string, args: { dry?: boolean; name?: string | null; meta?: unknown[]; storage?: string[] } = {}) =>
  service.rpc('admin_delete_client', {
    p_client_id: clientId,
    p_actor: actor,
    p_dry_run: args.dry ?? true,
    p_confirm_name: args.name ?? null,
    p_meta: args.meta ?? [],
    p_storage: args.storage ?? [],
  })

/** The error a statement raises, as "SQLSTATE|message" (REST would hide it behind pglite#958) */
async function raised(sql: string): Promise<string | null> {
  const { data, error } = await service.rpc('test_error', { statement: sql })
  if (error) throw new Error(error.message)
  return data as string | null
}
const uuidLiteral = (id: string) => `'${id}'::uuid`
const adminCall = (clientId: string, actor: string, opts: { dry: boolean; name?: string; meta?: unknown[] }) =>
  `select public.admin_delete_client(${uuidLiteral(clientId)}, ${uuidLiteral(actor)}, ${opts.dry}, ${opts.name ? `'${opts.name}'` : 'null'}, '${JSON.stringify(opts.meta ?? [])}'::jsonb, '[]'::jsonb)`

async function rows(table: string, column: string, value: string) {
  const { data, error } = await service.from(table).select('*').eq(column, value)
  if (error) throw new Error(`${table}: ${error.message}`)
  return data ?? []
}

/**
 * A client with something in every table the delete touches. `orgType`
 * 'direct' is one business that is its own organization; 'agency' one client
 * of several.
 */
async function richClient(orgType: 'direct' | 'agency') {
  const t = tag()
  const org = await ok(service.from('organizations').insert({ name: `Org ${t}`, slug: `org-${t}`, org_type: orgType }).select('id').single<{ id: string }>())
  const name = `Client ${t}`
  const client = await ok(service.from('clients').insert({ organization_id: org.id, name, slug: `client-${t}` }).select('id').single<{ id: string }>())
  const clientId = client.id
  const sa = await superAdmin()

  const facebook = await ok(
    service.from('channels').insert({ client_id: clientId, type: 'facebook', name: 'FB', external_id: `page-${t}` }).select('id').single<{ id: string }>()
  )
  await ok(service.from('channel_secrets').insert({ channel_id: facebook.id, access_token: 'EAAG-secret' }).select('channel_id').single())
  const website = await ok(service.from('channels').insert({ client_id: clientId, type: 'website', name: 'Web' }).select('id').single<{ id: string }>())

  const conversation = await ok(
    service.from('conversations').insert({ client_id: clientId, channel_id: website.id, contact_identifier: `c-${t}` }).select('id').single<{ id: string }>()
  )
  await ok(service.from('messages').insert({ conversation_id: conversation.id, role: 'user', content: 'hello' }).select('id').single())
  await ok(service.from('conversation_follow_ups').insert({ conversation_id: conversation.id, client_id: clientId, number: 1, customer_message_seq: 1 }).select('id').single())

  const branch = await ok(service.from('branches').select('id').eq('client_id', clientId).limit(1).single<{ id: string }>())
  const lead = await ok(service.from('leads').insert({ client_id: clientId, name: `Lead ${t}`, branch_id: branch.id }).select('id').single<{ id: string }>())
  await ok(service.from('lead_events').insert({ lead_id: lead.id, event_type: 'created' }).select('id').single())
  await ok(service.from('branch_closures').insert({ client_id: clientId, branch_id: branch.id, date: '2030-01-01' }).select('id').single())

  const doc = await ok(service.from('knowledge_documents').insert({ client_id: clientId, title: 'Doc', content: 'text', status: 'ready' }).select('id').single<{ id: string }>())
  await ok(service.from('knowledge_documents').insert({ client_id: clientId, title: 'Doc', content: 'chunk', status: 'ready', source_document_id: doc.id, chunk_index: 0 }).select('id').single())

  await ok(service.from('usage_alerts').insert({ organization_id: org.id, client_id: clientId, limit_type: 'messages', threshold: 50 }).select('id').single())
  await ok(
    service
      .from('invoices')
      .insert({ organization_id: org.id, client_id: clientId, invoice_number: `INV-${t}`, amount: 10, period_start: '2030-01-01', period_end: '2030-02-01' })
      .select('id')
      .single()
  )
  await ok(service.from('organization_invites').insert({ organization_id: org.id, client_id: clientId, email: `invite-${t}@example.com` }).select('id').single())
  await ok(service.from('meta_comment_replies').insert({ comment_id: `cm-${t}`, channel_id: facebook.id }).select('comment_id').single())
  await ok(service.from('meta_comment_actions').insert({ client_id: clientId, channel_id: facebook.id, comment_id: `cm-${t}`, action: 'hide', ok: true }).select('id').single())
  await ok(service.from('meta_pending_statuses').insert({ message_id: `m-${t}`, channel_id: facebook.id, status: 'sent' }).select('message_id').single())
  await ok(service.from('meta_post_authors').insert({ post_id: `p-${t}`, channel_id: facebook.id, page_owned: true }).select('post_id').single())
  await ok(service.from('processed_meta_messages').insert({ message_id: `pm-${t}`, channel_id: facebook.id }).select('message_id').single())
  await ok(
    service.from('client_subscription_events').insert({ client_id: clientId, action: 'activate', from_status: 'trial', to_status: 'active', period_end: '2030-01-01' }).select('id').single()
  )
  await ok(service.from('client_custom_pricing').insert({ client_id: clientId, discount_type: 'percentage', discount_percentage: 10 }).select('id').single())

  // The ledger
  await ok(service.from('ai_usage').insert({ organization_id: org.id, client_id: clientId, operation: 'chat_reply', model: 'm', prompt_tokens: 5, completion_tokens: 5 }).select('id').single())
  await ok(service.from('ai_usage').insert({ organization_id: org.id, client_id: clientId, operation: 'lead_analysis', model: 'm', prompt_tokens: 7, completion_tokens: 1 }).select('id').single())

  // The biggest plan: the agency test seats five accounts on one client
  const big = await ok(service.from('plans').select('id').eq('slug', 'business_pro').single<{ id: string }>())
  await ok(service.from('client_subscriptions').update({ plan_id: big.id }).eq('client_id', clientId).select('id').single())

  // Accounts: the client's own admin, in the organization
  const owner = await createUser('client_admin', org.id, 'owner')
  await ok(service.from('client_members').insert({ client_id: clientId, user_id: owner.id, role: 'client_admin' }).select('id').single())
  await ok(service.from('meta_connect_pending').insert({ user_id: owner.id, client_id: clientId, locale: 'en', expires_at: '2031-01-01' }).select('id').single())

  // Organization-level rows that go with a direct business
  if (orgType === 'direct') {
    const plan = await ok(service.from('plans').select('id').limit(1).single<{ id: string }>())
    await ok(service.from('subscriptions').upsert({ organization_id: org.id, plan_id: plan.id }, { onConflict: 'organization_id' }).select('id').single())
    await ok(service.from('custom_pricing').insert({ organization_id: org.id, discount_type: 'percentage', discount_percentage: 5 }).select('id').single())
    await ok(service.from('impersonation_sessions').insert({ super_admin_id: sa.id, target_organization_id: org.id }).select('id').single())
  }

  return { orgId: org.id, clientId, name, owner, sa, facebookId: facebook.id, branchId: branch.id, conversationId: conversation.id, leadId: lead.id }
}

const planOf = async (clientId: string, actor: string) => {
  const { data, error } = await call(clientId, actor)
  if (error) throw new Error(error.message)
  return data as Plan
}

describe('the dry run', () => {
  it('says what a delete would remove, per table, and writes nothing', async () => {
    const f = await richClient('direct')
    const before = (await rows('messages', 'content', 'hello')).length
    const plan = await planOf(f.clientId, f.sa.id)

    expect(plan.client).toEqual({ id: f.clientId, name: f.name })
    expect(plan.organization).toMatchObject({ id: f.orgId, delete: true, other_clients: 0 })
    expect(plan.protected).toBeNull()
    // The rich fixture has something in every table: a table the plan did not look at would show here as 0
    const empty = Object.entries(plan.counts).filter(([, n]) => n === 0).map(([table]) => table)
    expect(empty).toEqual([])
    expect(plan.counts).toMatchObject({ channels: 2, channel_secrets: 1, knowledge_documents: 1, knowledge_chunks: 1, users: 1, organizations: 1, clients: 1 })
    expect(plan.kept.ai_usage).toBe(2)
    expect(plan.channels.map((c) => c.type).sort()).toEqual(['facebook', 'website'])

    // Nothing was written
    expect((await rows('clients', 'id', f.clientId)).length).toBe(1)
    expect((await rows('deleted_clients', 'client_id', f.clientId)).length).toBe(0)
    expect((await rows('messages', 'content', 'hello')).length).toBe(before)
  })

  it('is the default: a call that does not say dry_run = false deletes nothing', async () => {
    const f = await richClient('direct')
    const { data, error } = await service.rpc('admin_delete_client', { p_client_id: f.clientId, p_actor: f.sa.id })
    expect(error).toBeNull()
    expect((data as Plan).counts.clients).toBe(1)
    expect((await rows('clients', 'id', f.clientId)).length).toBe(1)
  })

  it('covers every table that carries a client id', async () => {
    const f = await richClient('direct')
    const plan = await planOf(f.clientId, f.sa.id)
    const { data } = await service.rpc('test_table_guards')
    const withClientId = (data as { table_name: string; has_client_id: boolean }[]).filter((t) => t.has_client_id).map((t) => t.table_name)
    // ai_usage is the ledger: kept on purpose; deleted_clients is where the record goes
    // deletion_protections: a protected client can't be deleted, so it has none to remove
    const unaccounted = withClientId.filter((table) => !(table in plan.counts) && !['ai_usage', 'invoices', 'deleted_clients', 'deletion_protections'].includes(table))
    expect(unaccounted).toEqual([])
  })
})

describe('the real run', () => {
  it('removes a direct business completely: what the plan said is what was deleted, and the ledger stays', async () => {
    const f = await richClient('direct')
    const plan = await planOf(f.clientId, f.sa.id)

    const { data, error } = await call(f.clientId, f.sa.id, { dry: false, name: f.name, meta: [{ channel_id: f.facebookId, outcome: 'unsubscribed' }], storage: [`${f.clientId}/doc/a.pdf`] })
    expect(error).toBeNull()
    const result = data as { counts: Record<string, number> }
    expect(result.counts).toEqual(plan.counts)

    // Every table, by the client or its organization: nothing left
    for (const table of ['channels', 'conversations', 'leads', 'branches', 'branch_closures', 'knowledge_documents', 'bot_settings', 'client_subscriptions', 'client_members', 'client_subscription_events', 'client_custom_pricing', 'usage_alerts', 'organization_invites', 'meta_connect_pending', 'meta_comment_actions']) {
      expect(await rows(table, 'client_id', f.clientId), table).toEqual([])
    }
    expect(await rows('channel_secrets', 'channel_id', f.facebookId)).toEqual([])
    expect(await rows('messages', 'conversation_id', f.conversationId)).toEqual([])
    expect(await rows('lead_events', 'lead_id', f.leadId)).toEqual([])
    expect(await rows('clients', 'id', f.clientId)).toEqual([])
    expect(await rows('organizations', 'id', f.orgId)).toEqual([])
    expect(await rows('subscriptions', 'organization_id', f.orgId)).toEqual([])
    expect(await rows('custom_pricing', 'organization_id', f.orgId)).toEqual([])
    expect(await rows('impersonation_sessions', 'target_organization_id', f.orgId)).toEqual([])
    expect(await rows('users', 'id', f.owner.id)).toEqual([])
    // The super admin who did it is untouched
    expect((await rows('users', 'id', f.sa.id)).length).toBe(1)

    // The ledger: both rows, still carrying the dead ids
    const ledger = await rows('ai_usage', 'client_id', f.clientId)
    expect(ledger.length).toBe(2)
    expect(ledger.every((row) => row.organization_id === f.orgId)).toBe(true)

    // Invoices are financial records: kept, with the dead ids, their amount untouched
    const invoices = await rows('invoices', 'client_id', f.clientId)
    expect(invoices).toHaveLength(1)
    expect(invoices[0]).toMatchObject({ organization_id: f.orgId, amount: 10 })
    expect(plan.kept.invoices).toBe(1)

    // The tombstone is also the audit record
    const [tomb] = await rows('deleted_clients', 'client_id', f.clientId)
    expect(tomb).toMatchObject({ client_id: f.clientId, name: f.name, organization_id: f.orgId, organization_deleted: true, deleted_by: f.sa.id })
    expect(tomb.deleted_by_email).toEqual(expect.stringContaining('@'))
    expect(tomb.counts).toEqual(plan.counts)
    expect(tomb.meta_outcomes).toEqual([{ channel_id: f.facebookId, outcome: 'unsubscribed' }])
    expect(tomb.pending_cleanup).toEqual({ storage: [`${f.clientId}/doc/a.pdf`] })
    // Accounts are recorded by id and role, never by address
    expect(tomb.users).toEqual([{ id: f.owner.id, role: 'client_admin', action: 'delete', reason: null }])
  })

  it('the AI usage report still lists a deleted client that used the AI in the period', async () => {
    const f = await richClient('direct')
    await call(f.clientId, f.sa.id, { dry: false, name: f.name, meta: [{ channel_id: f.facebookId, outcome: 'unsubscribed' }] })

    const { data, error } = await userClient(f.sa.id).rpc('get_ai_usage_report', {
      p_from: new Date(Date.now() - 3600_000).toISOString(),
      p_to: new Date(Date.now() + 3600_000).toISOString(),
    })
    expect(error).toBeNull()
    const row = (data as { client_id: string; client_name: string; requests: number; total_tokens: number }[]).find((r) => r.client_id === f.clientId)
    expect(row).toMatchObject({ client_name: f.name, requests: 2, total_tokens: 18 })
  })
})

describe('whose accounts go', () => {
  it('an agency keeps its organization, its org admin and its other clients; only accounts that belong to this client alone go', async () => {
    const f = await richClient('agency')
    const keepClient = await ok(service.from('clients').insert({ organization_id: f.orgId, name: 'Other', slug: `o-${tag()}` }).select('id').single<{ id: string }>())

    const orgAdmin = await createUser('org_admin', f.orgId, 'agency admin')
    const shared = await createUser('client_admin', f.orgId, 'on two clients')
    const staff = await createUser('super_admin', null, 'staff member of the client')
    const alone = await createUser('team_member', f.orgId, 'this client only')
    for (const [user, client] of [[orgAdmin, f.clientId], [shared, f.clientId], [shared, keepClient.id], [staff, f.clientId], [alone, f.clientId]] as const) {
      await ok(service.from('client_members').insert({ client_id: client, user_id: user.id, role: 'team_member' }).select('id').single())
    }

    const plan = await planOf(f.clientId, f.sa.id)
    const decision = Object.fromEntries(plan.users.map((u) => [u.id, `${u.action}:${u.reason ?? ''}`]))
    expect(decision).toEqual({
      [f.owner.id]: 'delete:',
      [alone.id]: 'delete:',
      [orgAdmin.id]: 'detach:org_admin_of_kept_organization',
      [shared.id]: 'detach:member_of_other_client',
      [staff.id]: 'detach:super_admin',
    })
    expect(plan.organization.delete).toBe(false)

    const { error } = await call(f.clientId, f.sa.id, { dry: false, name: f.name, meta: [{ channel_id: f.facebookId, outcome: 'kept' }] })
    expect(error).toBeNull()

    for (const gone of [f.owner, alone]) expect(await rows('users', 'id', gone.id), gone.id).toEqual([])
    for (const kept of [orgAdmin, shared, staff]) expect((await rows('users', 'id', kept.id)).length, kept.id).toBe(1)
    // Detached from this client, still on the other
    expect(await rows('client_members', 'client_id', f.clientId)).toEqual([])
    expect((await rows('client_members', 'user_id', shared.id)).map((m) => m.client_id)).toEqual([keepClient.id])
    expect((await rows('organizations', 'id', f.orgId)).length).toBe(1)
    expect((await rows('clients', 'id', keepClient.id)).length).toBe(1)
    expect((await rows('deleted_clients', 'client_id', f.clientId))[0].organization_deleted).toBe(false)
  })

  it('a direct business: a super admin who is a member keeps their profile, homeless', async () => {
    const f = await richClient('direct')
    // A super admin attached to the business's own organization
    await ok(service.from('users').update({ organization_id: f.orgId }).eq('id', f.sa.id).select('id').single())
    await ok(service.from('client_members').insert({ client_id: f.clientId, user_id: f.sa.id, role: 'client_admin' }).select('id').single())

    const { error } = await call(f.clientId, f.sa.id, { dry: false, name: f.name, meta: [{ channel_id: f.facebookId, outcome: 'unsubscribed' }] })
    expect(error).toBeNull()
    const [profile] = await rows('users', 'id', f.sa.id)
    expect(profile).toMatchObject({ role: 'super_admin', organization_id: null })
    expect(await rows('organizations', 'id', f.orgId)).toEqual([])
  })
})

describe('an orphan: the auth user was deleted by hand, the organization and the client stayed', () => {
  it('is flagged in the dry run, and deleted without failing on the missing user', async () => {
    const f = await richClient('direct')
    // What deleting the auth user in the dashboard leaves: its profile and membership go, the rest stays
    const gone = await service.rpc('test_delete_auth_user', { p_id: f.owner.id })
    expect(gone.error).toBeNull()
    expect(await rows('users', 'id', f.owner.id)).toEqual([])
    expect(await rows('client_members', 'client_id', f.clientId)).toEqual([])
    expect((await rows('clients', 'id', f.clientId)).length).toBe(1)

    const plan = await planOf(f.clientId, f.sa.id)
    expect(plan.orphaned).toBe(true)
    expect(plan.users).toEqual([])
    expect(plan.counts.users).toBe(0)

    const { data, error } = await call(f.clientId, f.sa.id, { dry: false, name: f.name, meta: [{ channel_id: f.facebookId, outcome: 'unsubscribed' }] })
    expect(error).toBeNull()
    expect((data as { counts: Record<string, number> }).counts).toMatchObject({ users: 0, clients: 1, organizations: 1, channels: 2 })
    expect(await rows('clients', 'id', f.clientId)).toEqual([])
    expect(await rows('organizations', 'id', f.orgId)).toEqual([])
    expect((await rows('ai_usage', 'client_id', f.clientId)).length).toBe(2)
    const [tomb] = await rows('deleted_clients', 'client_id', f.clientId)
    expect(tomb.users).toEqual([])
  })

  it('a client with accounts is not flagged', async () => {
    const f = await richClient('direct')
    expect((await planOf(f.clientId, f.sa.id)).orphaned).toBe(false)
  })
})

describe('what is refused, and leaves everything where it was', () => {
  const intact = async (f: Awaited<ReturnType<typeof richClient>>) => {
    expect((await rows('clients', 'id', f.clientId)).length).toBe(1)
    expect((await rows('channels', 'client_id', f.clientId)).length).toBe(2)
    expect((await rows('users', 'id', f.owner.id)).length).toBe(1)
    expect((await rows('deleted_clients', 'client_id', f.clientId)).length).toBe(0)
  }
  const meta = (f: { facebookId: string }) => [{ channel_id: f.facebookId, outcome: 'unsubscribed' }]

  it('anyone who is not a super admin, including an org admin', async () => {
    const f = await richClient('direct')
    for (const user of [f.owner, await createUser('org_admin', f.orgId, 'org admin')]) {
      expect(await raised(adminCall(f.clientId, user.id, { dry: false, name: f.name, meta: meta(f) }))).toContain('refused:not_super_admin')
    }
    expect(await raised(adminCall(f.clientId, randomUUID(), { dry: true }))).toContain('refused:not_super_admin')
    await intact(f)
  })

  it('a name that is not exactly the client’s name', async () => {
    const f = await richClient('direct')
    for (const typed of [f.name.toLowerCase(), `${f.name} `, 'x']) {
      expect(await raised(adminCall(f.clientId, f.sa.id, { dry: false, name: typed, meta: meta(f) }))).toContain('refused:name_mismatch')
    }
    expect(await raised(adminCall(f.clientId, f.sa.id, { dry: false, meta: meta(f) }))).toContain('refused:name_mismatch')
    await intact(f)
  })

  it('a client that does not exist', async () => {
    const sa = await superAdmin()
    // The dry run answers null; the real run is the error
    expect((await call(randomUUID(), sa.id)).data).toBeNull()
    expect(await raised(adminCall(randomUUID(), sa.id, { dry: false, name: 'x' }))).toContain('refused:not_found')
  })

  it('a Meta channel the server has not reported detached (none, a failure, or an outcome that is not one)', async () => {
    const f = await richClient('direct')
    for (const entries of [[], [{ channel_id: f.facebookId, outcome: 'refused' }], [{ channel_id: f.facebookId, outcome: 'not_possible' }], [{ channel_id: randomUUID(), outcome: 'unsubscribed' }]]) {
      expect(await raised(adminCall(f.clientId, f.sa.id, { dry: false, name: f.name, meta: entries })), JSON.stringify(entries)).toContain('refused:meta_not_unsubscribed')
    }
    await intact(f)
  })

  it('a protected client: the dry run says so, the real run refuses, and so does a direct delete by any path', async () => {
    const f = await richClient('direct')
    await ok(service.from('deletion_protections').insert({ client_id: f.clientId, reason: 'Meta App Review: test' }).select('id').single())

    expect((await planOf(f.clientId, f.sa.id)).protected).toBe('Meta App Review: test')
    expect(await raised(adminCall(f.clientId, f.sa.id, { dry: false, name: f.name, meta: meta(f) }))).toContain('refused:protected')
    // The trigger on clients: the service role, the SQL editor and an organization's cascade all reach it
    expect(await raised(`delete from public.clients where id = ${uuidLiteral(f.clientId)}`)).toContain('refused:protected')
    expect(await raised(`delete from public.organizations where id = ${uuidLiteral(f.orgId)}`)).toContain('refused:protected')
    await intact(f)

    // Lifting the protection (the owner's one statement) lets it through
    await service.from('deletion_protections').delete().eq('client_id', f.clientId)
    const { error } = await call(f.clientId, f.sa.id, { dry: false, name: f.name, meta: meta(f) })
    expect(error).toBeNull()
  })

  it('a client with a protected e-mail address among the accounts that would go', async () => {
    const f = await richClient('direct')
    const email = `review-${tag()}@example.com`
    await ok(service.from('users').update({ email }).eq('id', f.owner.id).select('id').single())
    await ok(service.from('deletion_protections').insert({ email: email.toUpperCase(), reason: 'Meta App Review: test login' }).select('id').single())

    expect((await planOf(f.clientId, f.sa.id)).protected).toBe('Meta App Review: test login')
    expect(await raised(adminCall(f.clientId, f.sa.id, { dry: false, name: f.name, meta: meta(f) }))).toContain('refused:protected')
    await intact(f)
    await service.from('deletion_protections').delete().eq('email', email.toUpperCase())
  })

  it('the review clinic and its login are protected from the day the migration runs', async () => {
    const { data, error } = await service.from('deletion_protections').select('client_id, email, reason').like('reason', 'Meta App Review%')
    expect(error).toBeNull()
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ client_id: '7b5b2d2c-6ddf-44e0-83c8-c0168cfb5170' }),
        expect.objectContaining({ email: 'review@mudrik-ai.com' }),
      ])
    )
  })
})

describe('a step that fails commits nothing and names the step', () => {
  it('an account something still points at cannot be deleted: the users step fails and every earlier delete is rolled back', async () => {
    const f = await richClient('direct')
    expect((await service.rpc('test_pin_user', { p_id: f.owner.id, p_pinned: true })).error).toBeNull()

    const message = await raised(adminCall(f.clientId, f.sa.id, { dry: false, name: f.name, meta: [{ channel_id: f.facebookId, outcome: 'unsubscribed' }] }))
    expect(message).toMatch(/^23503\|delete_client_failed\|users\|/)

    // Everything before the failing step had already run inside the transaction
    expect((await rows('leads', 'client_id', f.clientId)).length).toBe(1)
    expect((await rows('conversations', 'client_id', f.clientId)).length).toBe(1)
    expect((await rows('messages', 'conversation_id', f.conversationId)).length).toBe(1)
    expect((await rows('channel_secrets', 'channel_id', f.facebookId)).length).toBe(1)
    expect((await rows('client_members', 'client_id', f.clientId)).length).toBe(1)
    expect((await rows('users', 'id', f.owner.id)).length).toBe(1)
    expect((await rows('clients', 'id', f.clientId)).length).toBe(1)
    expect((await rows('organizations', 'id', f.orgId)).length).toBe(1)
    expect((await rows('deleted_clients', 'client_id', f.clientId)).length).toBe(0)
    expect((await rows('ai_usage', 'client_id', f.clientId)).length).toBe(2)
    await service.rpc('test_pin_user', { p_id: f.owner.id, p_pinned: false })
  })
})

describe('nobody deletes a client through the API', () => {
  it('not a client admin, an org admin, a team member, a super admin, nor anon', async () => {
    const f = await seedClient()
    const clientAdmin = await createUser('client_admin', f.organizationId, 'client admin')
    const orgAdmin = await createUser('org_admin', f.organizationId, 'org admin')
    const team = await createUser('team_member', f.organizationId, 'team')
    const sa = await superAdmin()
    await service.from('client_members').insert([
      { client_id: f.clientId, user_id: clientAdmin.id, role: 'client_admin' },
      { client_id: f.clientId, user_id: team.id, role: 'team_member' },
    ])

    for (const [who, user] of Object.entries({ clientAdmin, orgAdmin, team, sa })) {
      const { error } = await userClient(user.id).from('clients').delete().eq('id', f.clientId).select('id')
      // Either an error or zero rows: never a delete
      void error
      expect((await rows('clients', 'id', f.clientId)).length, who).toBe(1)
    }
    // anon: a JWT with the anon role, as the browser's public key carries
    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, signJwt({ role: 'anon', iss: 'supabase' }), { auth: { persistSession: false } })
    await anon.from('clients').delete().eq('id', f.clientId)
    expect((await rows('clients', 'id', f.clientId)).length).toBe(1)
  })

  it('but an org admin still creates, reads and updates the clients of their organization', async () => {
    const f = await seedClient()
    const orgAdmin = await createUser('org_admin', f.organizationId, 'org admin')
    const db = userClient(orgAdmin.id)
    const created = await db.from('clients').insert({ organization_id: f.organizationId, name: 'Second', slug: `s-${tag()}` }).select('id').single<{ id: string }>()
    expect(created.error).toBeNull()
    const read = await db.from('clients').select('id').eq('id', f.clientId)
    expect(read.data).toHaveLength(1)
    const updated = await db.from('clients').update({ name: 'Renamed' }).eq('id', f.clientId).select('id')
    expect(updated.data).toHaveLength(1)
  })

  it('the function and its plan are callable by the service role alone', async () => {
    const f = await richClient('direct')
    const db = userClient(f.sa.id)
    const run = await db.rpc('admin_delete_client', { p_client_id: f.clientId, p_actor: f.sa.id, p_dry_run: false, p_confirm_name: f.name })
    expect(run.error).not.toBeNull()
    expect((await db.rpc('delete_client_plan', { p_client_id: f.clientId })).error).not.toBeNull()
    expect((await rows('clients', 'id', f.clientId)).length).toBe(1)
  })

  it('the tombstone table is readable by a super admin and nobody else', async () => {
    const f = await richClient('direct')
    await call(f.clientId, f.sa.id, { dry: false, name: f.name, meta: [{ channel_id: f.facebookId, outcome: 'unsubscribed' }] })
    const seen = await userClient(f.sa.id).from('deleted_clients').select('client_id').eq('client_id', f.clientId)
    expect(seen.data).toHaveLength(1)
    const other = await createUser('org_admin', null, 'someone else')
    const hidden = await userClient(other.id).from('deleted_clients').select('client_id').eq('client_id', f.clientId)
    expect(hidden.data ?? []).toHaveLength(0)
  })
})
