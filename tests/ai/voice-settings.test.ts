import { describe, expect, it } from 'vitest'
import { loadBotSettings } from '@/lib/ai/bot'
import { botSettingsSchema } from '@/lib/types/bot-settings'
import { NEEDS_HUMAN_REASONS } from '@/lib/types/conversations'
import ar from '../../messages/ar.json'
import en from '../../messages/en.json'
import { seedClient, serviceClient } from '../harness/helpers'

/**
 * THE TWO SWITCHES (bot_settings.understand_voice, understand_images): off for
 * a client that has never touched them, read as booleans, saved with the rest
 * of the settings, never taken for anything but true. And every reason a
 * conversation can wait for a person has its three dashboard strings in both
 * languages.
 */

describe('the voice and image switches', () => {
  it('are off for a client that never chose, whether it has a row or the defaults answer for it', async () => {
    const { clientId } = await seedClient()
    const settings = await loadBotSettings(serviceClient(), clientId)
    expect(settings).toMatchObject({ understand_voice: false, understand_images: false })
    const other = await loadBotSettings(serviceClient(), crypto.randomUUID())
    expect(other).toMatchObject({ understand_voice: false, understand_images: false })
  })

  it('are read as saved, one at a time', async () => {
    const { clientId } = await seedClient()
    const service = serviceClient()
    await service.from('bot_settings').update({ understand_voice: true }).eq('client_id', clientId)
    expect(await loadBotSettings(service, clientId)).toMatchObject({ understand_voice: true, understand_images: false })
    await service.from('bot_settings').update({ understand_images: true }).eq('client_id', clientId)
    expect(await loadBotSettings(service, clientId)).toMatchObject({ understand_voice: true, understand_images: true })
  })

  it('travel with the rest of the settings through the schema the form and the action share, and nothing but a boolean passes', async () => {
    const { clientId } = await seedClient()
    const current = await loadBotSettings(serviceClient(), clientId)
    expect(botSettingsSchema.safeParse({ ...current, understand_voice: true }).success).toBe(true)
    expect(botSettingsSchema.safeParse({ ...current, understand_voice: 'yes' }).success).toBe(false)
    const { understand_images: _omitted, ...without } = current
    expect(botSettingsSchema.safeParse(without).success).toBe(false)
  })
})

describe('every reason a conversation waits for a person', () => {
  it.each(NEEDS_HUMAN_REASONS)('%s has its badge, banner and action in Arabic and English', (reason) => {
    for (const [name, messages] of [['ar', ar], ['en', en]] as const) {
      const needsHuman = messages.conversations.needsHuman as Record<'badge' | 'banner' | 'action', Record<string, string>>
      for (const part of ['badge', 'banner', 'action'] as const) {
        expect(needsHuman[part][reason], `${name}.conversations.needsHuman.${part}.${reason}`).toBeTruthy()
      }
    }
  })

  it('media_failed and medical_image are marks only: they are among the reasons the database accepts', () => {
    expect(NEEDS_HUMAN_REASONS).toEqual(expect.arrayContaining(['media_failed', 'medical_image']))
  })
})
