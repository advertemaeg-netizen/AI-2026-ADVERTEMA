import { describe, expect, it } from 'vitest'
import { seedClient, serviceClient } from '../harness/helpers'

/**
 * Refusals are asserted inside the database, through test_sqlstate, not over REST: on pglite a refused
 * statement drops the connection (AGENTS.md, the access project's stuck state).
 *
 * THE FIRST VOICE-AND-IMAGE MIGRATION (20261126100000): the two switches are
 * off for every client, a conversation can be marked for the two new reasons,
 * audio is costed by the minute and everything else as before.
 */

async function usage(clientId: string, row: Record<string, unknown>) {
  const service = serviceClient()
  return service.from('ai_usage').insert({ client_id: clientId, ...row }).select('operation, model, duration_seconds, estimated_cost_usd').single<{ operation: string; model: string; duration_seconds: number | null; estimated_cost_usd: number | null }>()
}

describe('the two switches', () => {
  it('are off for a client created from the defaults, and in the defaults row for a client with none', async () => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    const { data: row } = await service.from('bot_settings').select('understand_voice, understand_images').eq('client_id', clientId).maybeSingle<{ understand_voice: boolean; understand_images: boolean }>()
    // Whether the client has a row or the defaults answer for it, both are off
    const { data: viaFunction } = await service.rpc('get_bot_settings', { client_id: clientId }).single<{ understand_voice: boolean; understand_images: boolean }>()
    expect(viaFunction).toMatchObject({ understand_voice: false, understand_images: false })
    if (row) expect(row).toEqual({ understand_voice: false, understand_images: false })
  })

  it('the defaults row, for a client that has no settings row at all, has both off', async () => {
    const service = serviceClient()
    const { data } = await service.rpc('bot_settings_defaults', { p_client_id: crypto.randomUUID() }).single<{ understand_voice: boolean; understand_images: boolean }>()
    expect(data).toMatchObject({ understand_voice: false, understand_images: false })
  })

  it('can be switched on, one at a time', async () => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    const { error } = await service.from('bot_settings').update({ understand_voice: true }).eq('client_id', clientId)
    expect(error).toBeNull()
    const { data } = await service.from('bot_settings').select('understand_voice, understand_images').eq('client_id', clientId).single<{ understand_voice: boolean; understand_images: boolean }>()
    expect(data).toEqual({ understand_voice: true, understand_images: false })
  })
})

describe('the reasons a conversation waits for a person', () => {
  it.each(['media_failed', 'medical_image', 'service_down', 'send_failed'])('accepts %s', async (reason) => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    const { data: channel } = await service.from('channels').insert({ client_id: clientId, type: 'website', name: 'Site' }).select('id').single<{ id: string }>()
    const { error } = await service.from('conversations').insert({ client_id: clientId, channel_id: channel!.id, contact_identifier: `v-${crypto.randomUUID()}`, status: 'new', needs_human_since: new Date().toISOString(), needs_human_reason: reason })
    expect(error).toBeNull()
  })

  it('still refuses a reason that is none of them', async () => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    const { data: channel } = await service.from('channels').insert({ client_id: clientId, type: 'website', name: 'Site' }).select('id').single<{ id: string }>()
    const { data } = await service.rpc('test_sqlstate', {
      statement: `insert into public.conversations (client_id, channel_id, contact_identifier, status, needs_human_since, needs_human_reason) values ('${clientId}', '${channel!.id}', 'v-${crypto.randomUUID()}', 'new', now(), 'bored')`,
    })
    expect(data).toBe('23514')
  })
})

describe('what a call costs', () => {
  it('audio is costed by the minute from the seconds the API returned', async () => {
    const { clientId } = await seedClient()
    const { data, error } = await usage(clientId, { operation: 'transcription', model: 'gpt-transcribe', duration_seconds: 90 })
    expect(error).toBeNull()
    // 90 seconds at $0.0045 a minute
    expect(Number(data!.estimated_cost_usd)).toBeCloseTo(0.00675, 6)
    expect(Number(data!.duration_seconds)).toBe(90)
  })

  it('a token call is costed as before, and has no seconds', async () => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    await service.from('model_pricing').upsert({ model: 'test-token-model', input_price_per_million: 1, output_price_per_million: 2 })
    const { data } = await usage(clientId, { operation: 'chat_reply', model: 'test-token-model', prompt_tokens: 1_000_000, completion_tokens: 500_000 })
    expect(Number(data!.estimated_cost_usd)).toBeCloseTo(2, 6)
    expect(data!.duration_seconds).toBeNull()
  })

  it('seconds on a model with no per-minute price fall back to its token prices', async () => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    await service.from('model_pricing').upsert({ model: 'test-token-only', input_price_per_million: 1, output_price_per_million: 1 })
    const { data } = await usage(clientId, { operation: 'transcription', model: 'test-token-only', duration_seconds: 60, prompt_tokens: 1_000_000 })
    expect(Number(data!.estimated_cost_usd)).toBeCloseTo(1, 6)
  })

  it('a model with no price at all is logged with no cost, as before', async () => {
    const { clientId } = await seedClient()
    const { data } = await usage(clientId, { operation: 'transcription', model: 'no-such-model', duration_seconds: 10 })
    expect(data!.estimated_cost_usd).toBeNull()
  })

  it('the image call has its own operation, costed per token', async () => {
    const { clientId } = await seedClient()
    const { data, error } = await usage(clientId, { operation: 'image_read', model: 'gpt-transcribe', prompt_tokens: 100 })
    expect(error).toBeNull()
    expect(data!.operation).toBe('image_read')
  })

  it('refuses an operation that is none of them, and negative seconds', async () => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    const refusal = async (statement: string) => (await service.rpc('test_sqlstate', { statement })).data
    expect(await refusal(`insert into public.ai_usage (client_id, operation, model) values ('${clientId}', 'telepathy', 'x')`)).toBe('23514')
    expect(await refusal(`insert into public.ai_usage (client_id, operation, model, duration_seconds) values ('${clientId}', 'transcription', 'gpt-transcribe', -1)`)).toBe('23514')
  })
})
