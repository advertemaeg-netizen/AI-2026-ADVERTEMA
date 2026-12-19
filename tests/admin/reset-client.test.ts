import { describe, expect, it } from 'vitest'
import { seedClient, serviceClient } from '../harness/helpers'

/**
 * RESETTING ONE CLIENT (admin_reset_client, scripts/reset-client.ts): what its
 * visitors and testing left goes, in one transaction; its setup, its channels
 * and their secrets, ai_usage and its plan stay; the monthly count goes back
 * to zero; and a neighbouring client is not touched. Refusals are asserted
 * inside the database (test_sqlstate): on pglite a refused statement over
 * REST drops the connection.
 */

type Db = ReturnType<typeof serviceClient>

/** A client with everything a setup test leaves behind, and everything a reset must leave */
async function populated() {
  const { organizationId, clientId, channelId } = await seedClient()
  const service = serviceClient()
  const ok = <T>(result: { data: T | null; error: { message: string } | null }, what: string) => {
    if (result.error) throw new Error(`${what}: ${result.error.message}`)
    return result.data as T
  }

  ok(await service.from('channel_secrets').insert({ channel_id: channelId, access_token: 'EAAG-secret-kept' }), 'secret')
  const marked = ok(await service.from('conversations').insert({ client_id: clientId, channel_id: channelId, contact_identifier: `a-${crypto.randomUUID()}`, status: 'new', needs_human_since: new Date().toISOString(), needs_human_reason: 'media_failed' }).select('id').single<{ id: string }>(), 'conversation')
  const dm = ok(await service.from('conversations').insert({ client_id: clientId, channel_id: channelId, contact_identifier: `b-${crypto.randomUUID()}`, status: 'new' }).select('id').single<{ id: string }>(), 'conversation')
  ok(await service.from('messages').insert([
    { conversation_id: marked.id, role: 'user', content: 'x' },
    { conversation_id: marked.id, role: 'assistant', content: 'y' },
    { conversation_id: dm.id, role: 'user', content: 'z' },
  ]), 'messages')
  const lead = ok(await service.from('leads').insert({ client_id: clientId, conversation_id: dm.id, name: 'n', phone: '+201001234567', appointment_at: '2099-01-01T10:00:00Z' }).select('id').single<{ id: string }>(), 'lead')
  ok(await service.from('leads').insert({ client_id: clientId, name: 'm' }), 'lead')
  void lead
  ok(await service.from('meta_comment_replies').insert([
    { comment_id: `c-${crypto.randomUUID()}`, channel_id: channelId, dm_conversation_id: dm.id },
    { comment_id: `c-${crypto.randomUUID()}`, channel_id: channelId },
  ]), 'comment replies')
  ok(await service.from('meta_comment_actions').insert({ client_id: clientId, channel_id: channelId, comment_id: 'c-1', action: 'hide', ok: true }), 'comment actions')
  ok(await service.from('usage_alerts').insert([
    { organization_id: organizationId, client_id: clientId, limit_type: 'messages', threshold: 80 },
    // The organization's own alert (no client): never this client's to delete
    { organization_id: organizationId, limit_type: 'team_members', threshold: 80 },
  ]), 'usage alerts')
  ok(await service.from('ai_usage').insert([
    { client_id: clientId, conversation_id: dm.id, operation: 'chat_reply', model: 'gpt-6-luna', prompt_tokens: 100, completion_tokens: 20, estimated_cost_usd: 0.001 },
    { client_id: clientId, conversation_id: marked.id, operation: 'transcription', model: 'gpt-transcribe', duration_seconds: 30, prompt_tokens: 0, completion_tokens: 0, estimated_cost_usd: 0.00225 },
  ]), 'ai usage')
  ok(await service.from('processed_meta_messages').insert({ message_id: `wamid.${crypto.randomUUID()}`, channel_id: channelId }), 'processed message')
  ok(await service.from('client_subscriptions').update({ messages_used: 42, lead_capture_used: 5 }).eq('client_id', clientId), 'counter')
  return { service, organizationId, clientId, channelId, dm: dm.id, marked: marked.id }
}

async function snapshot(service: Db, clientId: string, channelId: string) {
  const count = async (table: string, column: string, value: string) => {
    const { count: n, error } = await service.from(table).select('*', { count: 'exact', head: true }).eq(column, value)
    if (error) throw error
    return n
  }
  const { data: sub } = await service.from('client_subscriptions').select('plan_id, status, trial_ends_at, current_period_end, messages_period_start, messages_used, lead_capture_used').eq('client_id', clientId).single()
  const { data: ai } = await service.from('ai_usage').select('id, estimated_cost_usd, conversation_id').eq('client_id', clientId).order('created_at')
  return {
    conversations: await count('conversations', 'client_id', clientId),
    leads: await count('leads', 'client_id', clientId),
    commentActions: await count('meta_comment_actions', 'client_id', clientId),
    commentReplies: await count('meta_comment_replies', 'channel_id', channelId),
    usageAlerts: await count('usage_alerts', 'client_id', clientId),
    channels: await count('channels', 'client_id', clientId),
    secrets: await count('channel_secrets', 'channel_id', channelId),
    settings: await count('bot_settings', 'client_id', clientId),
    branches: await count('branches', 'client_id', clientId),
    processed: await count('processed_meta_messages', 'channel_id', channelId),
    subscription: sub,
    ai: ai?.map((r) => [r.id, r.estimated_cost_usd]),
    aiLinked: ai?.filter((r) => r.conversation_id !== null).length,
  }
}

describe('admin_reset_client', () => {
  it('a dry run counts what would go and what stays, and writes nothing', async () => {
    const { service, clientId, channelId } = await populated()
    const before = await snapshot(service, clientId, channelId)

    const { data, error } = await service.rpc('admin_reset_client', { p_client_id: clientId })
    expect(error).toBeNull()
    expect(data).toMatchObject({
      dry_run: true,
      removed: { conversations: 2, messages: 3, conversations_marked_for_a_person: 1, leads: 2, leads_with_an_appointment: 1, meta_comment_replies: 2, meta_comment_actions: 1, usage_alerts: 1 },
      counter_before: { messages_used: 42, lead_capture_used: 5 },
      kept: { ai_usage_rows: 2, channels: 1, channel_secrets: 1, bot_settings: 1 },
    })
    expect(await snapshot(service, clientId, channelId)).toEqual(before)
  })

  it('removes the testing and keeps the setup: ai_usage whole, channels and secrets, settings, the plan; the counter at zero', async () => {
    const { service, clientId, channelId } = await populated()
    const before = await snapshot(service, clientId, channelId)

    const { data, error } = await service.rpc('admin_reset_client', { p_client_id: clientId, p_dry_run: false })
    expect(error).toBeNull()
    expect(data).toMatchObject({ dry_run: false, counter_after: { messages_used: 0, lead_capture_used: 0 } })

    const after = await snapshot(service, clientId, channelId)
    expect(after).toMatchObject({ conversations: 0, leads: 0, commentActions: 0, commentReplies: 0, usageAlerts: 0 })
    // Every row of ai_usage, with its cost; only the link to a conversation that is gone is cut
    expect(after.ai).toEqual(before.ai)
    expect(before.aiLinked).toBe(2)
    expect(after.aiLinked).toBe(0)
    // What stays
    expect(after).toMatchObject({ channels: 1, secrets: 1, settings: 1, branches: before.branches, processed: 1 })
    expect(after.subscription).toEqual({ ...before.subscription, messages_used: 0, lead_capture_used: 0 })
    // The secret is still the secret
    const { data: secret } = await service.from('channel_secrets').select('access_token').eq('channel_id', channelId).single<{ access_token: string }>()
    expect(secret?.access_token).toBe('EAAG-secret-kept')
  })

  it('the organization’s own usage alert stays: only the client’s goes', async () => {
    const { service, organizationId, clientId } = await populated()
    await service.rpc('admin_reset_client', { p_client_id: clientId, p_dry_run: false })
    const { data } = await service.from('usage_alerts').select('limit_type, client_id').eq('organization_id', organizationId)
    expect(data).toEqual([{ limit_type: 'team_members', client_id: null }])
  })

  it('does not touch another client, in the same organization or another', async () => {
    const one = await populated()
    const other = await populated()
    const otherBefore = await snapshot(other.service, other.clientId, other.channelId)

    await one.service.rpc('admin_reset_client', { p_client_id: one.clientId, p_dry_run: false })

    expect(await snapshot(other.service, other.clientId, other.channelId)).toEqual(otherBefore)
  })

  it('a returning commenter is a first-time one again: the thread rows the once-per-person rules read are gone', async () => {
    const { service, clientId, channelId } = await populated()
    // The comment thread as comments.ts keeps it: the private reply sent, the public reply on a post
    const { data: thread } = await service.from('conversations').insert({ client_id: clientId, channel_id: channelId, contact_identifier: 'commenter-1', thread: 'comments', status: 'new', auto_reply_enabled: false }).select('id').single<{ id: string }>()
    await service.from('messages').insert([
      { conversation_id: thread!.id, role: 'user', content: 'c', metadata: { privateReply: 'sent' } },
      { conversation_id: thread!.id, role: 'assistant', content: 'r', metadata: { commentReply: { postId: 'post-1' } } },
    ])

    await service.rpc('admin_reset_client', { p_client_id: clientId, p_dry_run: false })

    const { count } = await service.from('messages').select('id, conversations!inner(client_id)', { count: 'exact', head: true }).eq('conversations.client_id', clientId)
    expect(count).toBe(0)
  })

  it('an unknown client is refused, and the function is callable by the service role alone', async () => {
    const service = serviceClient()
    const refusal = async (statement: string) => (await service.rpc('test_sqlstate', { statement })).data
    expect(await refusal(`select public.admin_reset_client('${crypto.randomUUID()}', false)`)).toBe('P0002')
    // Granted to nobody else
    const granted = await refusal(`do $$ begin if has_function_privilege('authenticated', 'public.admin_reset_client(uuid, boolean)', 'execute') or has_function_privilege('anon', 'public.admin_reset_client(uuid, boolean)', 'execute') then raise exception 'granted'; end if; end $$`)
    expect(granted).toBeNull()
  })

  it('a client with no channel and no data resets to nothing without error', async () => {
    const { clientId, service } = await (async () => {
      const seeded = await seedClient()
      const service = serviceClient()
      await service.from('channels').delete().eq('client_id', seeded.clientId)
      return { clientId: seeded.clientId, service }
    })()
    const { data, error } = await service.rpc('admin_reset_client', { p_client_id: clientId, p_dry_run: false })
    expect(error).toBeNull()
    expect(data).toMatchObject({ removed: { conversations: 0, leads: 0, meta_comment_replies: 0 } })
  })
})
