import { afterEach, describe, expect, it, vi } from 'vitest'
import { maxDelayMs, replyDelay, showTyping } from '@/lib/meta/typing'
import { fallbackKind, fallbackText } from '@/lib/meta/attachment-fallback'
import { graphCalls, mockGraph, seedClient, serviceClient } from '../harness/helpers'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the pause before a reply', () => {
  it('1200 ms plus 35 ms a character, between 2 and 6 seconds, less what generating took', () => {
    expect(replyDelay(10, 0, 6000)).toBe(2000)
    expect(replyDelay(100, 0, 6000)).toBe(4700)
    expect(replyDelay(1000, 0, 6000)).toBe(6000)
    expect(replyDelay(100, 3000, 6000)).toBe(1700)
    expect(replyDelay(100, 9000, 6000)).toBe(0)
  })
  it('never waits past 20 seconds since the message', () => {
    expect(replyDelay(1000, 19_000, 30_000)).toBe(0)
    expect(replyDelay(1000, 5000, 30_000)).toBe(0)
  })
  it('the cap is BOT_TYPING_DELAY_MAX_MS: 6000 by default, 0 turns the pause off', () => {
    vi.stubEnv('BOT_TYPING_DELAY_MAX_MS', '')
    expect(maxDelayMs()).toBe(6000)
    vi.stubEnv('BOT_TYPING_DELAY_MAX_MS', '3000')
    expect(maxDelayMs()).toBe(3000)
    expect(replyDelay(1000, 0)).toBe(3000)
    vi.stubEnv('BOT_TYPING_DELAY_MAX_MS', '0')
    expect(replyDelay(100, 0)).toBe(0)
  })
})

describe('seen and typing', () => {
  async function channel(type: 'facebook' | 'instagram' | 'whatsapp') {
    const seeded = await seedClient()
    const service = serviceClient()
    const externalId = `X-${crypto.randomUUID()}`
    const { data } = await service.from('channels').insert({ client_id: seeded.clientId, type, name: type, external_id: externalId }).select('id').single<{ id: string }>()
    await service.from('channel_secrets').insert({ channel_id: data!.id, access_token: 'TOKEN-never-logged' })
    return { service, channelId: data!.id, externalId }
  }

  it('Messenger: mark_seen, then typing_on, to the person', async () => {
    vi.stubEnv('BOT_TYPING_INDICATOR', 'on')
    const { service, channelId, externalId } = await channel('facebook')
    mockGraph(() => Response.json({ recipient_id: 'P' }))
    await showTyping({ supabase: service, platform: 'messenger', channelId, to: 'PSID-1', messageId: 'm_1' })
    expect(graphCalls.map((c) => [c.url, c.body])).toEqual([
      [`https://graph.facebook.com/v25.0/${externalId}/messages`, { recipient: { id: 'PSID-1' }, sender_action: 'mark_seen' }],
      [`https://graph.facebook.com/v25.0/${externalId}/messages`, { recipient: { id: 'PSID-1' }, sender_action: 'typing_on' }],
    ])
  })

  it('WhatsApp: one call, read and typing, on the inbound message', async () => {
    vi.stubEnv('BOT_TYPING_INDICATOR', 'on')
    const { service, channelId, externalId } = await channel('whatsapp')
    mockGraph(() => Response.json({ success: true }))
    await showTyping({ supabase: service, platform: 'whatsapp', channelId, to: '2010', messageId: 'wamid.IN' })
    expect(graphCalls).toHaveLength(1)
    expect(graphCalls[0].url).toBe(`https://graph.facebook.com/v25.0/${externalId}/messages`)
    expect(graphCalls[0].body).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.IN', typing_indicator: { type: 'text' } })
  })

  it('a refused sender action is only logged: nothing throws, nothing is retried', async () => {
    vi.stubEnv('BOT_TYPING_INDICATOR', 'on')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { service, channelId } = await channel('instagram')
    mockGraph(() => Response.json({ error: { code: 100 } }, { status: 400 }))
    await expect(showTyping({ supabase: service, platform: 'instagram', channelId, to: 'IGSID', messageId: 'm' })).resolves.toBeUndefined()
    expect(graphCalls).toHaveLength(2)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('IGSID')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('TOKEN-never-logged')
    warn.mockRestore()
  })
})

describe('what an attachment gets', () => {
  it('an image, a voice note and anything else; a like, a sticker, a reaction and text get nothing', () => {
    expect(fallbackKind('image')).toBe('image')
    expect(fallbackKind('audio')).toBe('voice')
    for (const type of ['video', 'document', 'file', 'location', 'share', 'ig_reel', 'unsupported']) expect(fallbackKind(type)).toBe('other')
    for (const type of ['sticker', 'reaction', 'text']) expect(fallbackKind(type)).toBeNull()
  })
  it('English for English conversations', () => {
    expect(fallbackText('image', 'en')).toMatch(/image/)
    expect(fallbackText('image', 'ar')).not.toMatch(/[a-z]/i)
  })
})
