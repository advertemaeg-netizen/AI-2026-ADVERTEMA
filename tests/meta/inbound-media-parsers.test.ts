import { describe, expect, it } from 'vitest'
import { deliveryShape, inboundInstagramEvents, inboundMessengerEvents, inboundWhatsAppMessages } from '@/lib/meta/webhook'

/**
 * WHERE A VOICE NOTE OR AN IMAGE CAN BE FETCHED FROM (2026-12-17). The
 * parsers carry the media id (WhatsApp) or the payload URL (Messenger,
 * Instagram) of an audio or an image, and nothing else of any attachment.
 * WhatsApp's caption is read as the message's words. None of it is ever in
 * deliveryShape, which is what the log sees.
 */

const SECRET_ID = 'MEDIA-ID-never-logged'
const SECRET_URL = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=never-logged&ext=1&hash=never-logged'

function whatsapp(message: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550001111', phone_number_id: 'PN-1' },
              messages: [{ from: '201000000001', id: 'wamid.1', timestamp: '1780000000', ...message }],
            },
          },
        ],
      },
    ],
  }
}

function messaging(object: 'page' | 'instagram', message: Record<string, unknown>) {
  return { object, entry: [{ id: 'PAGE-1', messaging: [{ sender: { id: 'PSID-1' }, recipient: { id: 'PAGE-1' }, timestamp: 1780000000000, message: { mid: 'm_1', ...message } }] }] }
}

describe('WhatsApp media', () => {
  it('reads a voice note’s media id, mime type and voice flag, and no words', () => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type: 'audio', audio: { id: SECRET_ID, mime_type: 'audio/ogg; codecs=opus', sha256: 'x', voice: true } }))
    expect(message.media).toEqual({ id: SECRET_ID, mimeType: 'audio/ogg; codecs=opus', voice: true })
    expect(message.text).toBeUndefined()
  })

  it('an audio file that was not recorded in the app is not a voice note', () => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type: 'audio', audio: { id: SECRET_ID, mime_type: 'audio/mpeg', voice: false } }))
    expect(message.media).toEqual({ id: SECRET_ID, mimeType: 'audio/mpeg', voice: false })
  })

  it('reads an image’s media id and its caption as the message’s words', () => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type: 'image', image: { id: SECRET_ID, mime_type: 'image/jpeg', caption: 'شوف الصورة دي' } }))
    expect(message.media).toEqual({ id: SECRET_ID, mimeType: 'image/jpeg' })
    expect(message.text).toBe('شوف الصورة دي')
  })

  it('an image with no caption has no words', () => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type: 'image', image: { id: SECRET_ID, mime_type: 'image/jpeg' } }))
    expect(message.text).toBeUndefined()
  })

  it.each(['video', 'document'])('a %s’s caption is its words, and its media is not carried: only audio and image are ever read', (type) => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type, [type]: { id: SECRET_ID, caption: 'التقرير' } }))
    expect(message.text).toBe('التقرير')
    expect(message.media).toBeUndefined()
  })

  it('a sticker carries no media and no words', () => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type: 'sticker', sticker: { id: SECRET_ID, mime_type: 'image/webp', animated: false } }))
    expect(message.media).toBeUndefined()
    expect(message.text).toBeUndefined()
  })

  it('a text message’s body is still its words, with no media', () => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type: 'text', text: { body: 'السلام عليكم' } }))
    expect(message.text).toBe('السلام عليكم')
    expect(message.media).toBeUndefined()
  })

  it('an audio with no id has no media', () => {
    const [message] = inboundWhatsAppMessages(whatsapp({ type: 'audio', audio: { mime_type: 'audio/ogg' } }))
    expect(message.media).toBeUndefined()
  })

  it('the log’s view of the delivery carries neither the media id nor the caption', () => {
    const shape = JSON.stringify(deliveryShape(whatsapp({ type: 'image', image: { id: SECRET_ID, mime_type: 'image/jpeg', caption: 'caption-never-logged' } })))
    expect(shape).not.toContain(SECRET_ID)
    expect(shape).not.toContain('caption-never-logged')
    expect(shape).toContain('"image"')
  })
})

describe.each([
  ['Messenger', 'page', inboundMessengerEvents],
  ['Instagram', 'instagram', inboundInstagramEvents],
] as const)('%s media', (_name, object, parse) => {
  it('reads an image attachment’s URL', () => {
    const [event] = parse(messaging(object, { attachments: [{ type: 'image', payload: { url: SECRET_URL } }] }))
    expect(event).toMatchObject({ kind: 'message', type: 'image', media: { url: SECRET_URL } })
  })

  it('reads an audio attachment’s URL', () => {
    const [event] = parse(messaging(object, { attachments: [{ type: 'audio', payload: { url: SECRET_URL } }] }))
    expect(event).toMatchObject({ kind: 'message', type: 'audio', media: { url: SECRET_URL } })
  })

  it('keeps the typed words beside an image', () => {
    const [event] = parse(messaging(object, { text: 'شوف دي', attachments: [{ type: 'image', payload: { url: SECRET_URL } }] }))
    expect(event).toMatchObject({ type: 'image', text: 'شوف دي', media: { url: SECRET_URL } })
  })

  it.each(['video', 'file', 'share', 'story_mention', 'fallback'])('a %s carries no media: only audio and image are ever read', (type) => {
    const [event] = parse(messaging(object, { attachments: [{ type, payload: { url: SECRET_URL } }] }))
    expect(event).toMatchObject({ kind: 'message', type })
    expect(event).not.toHaveProperty('media')
  })

  it('a sticker (an image carrying a sticker_id) carries no media', () => {
    const [event] = parse(messaging(object, { attachments: [{ type: 'image', payload: { url: SECRET_URL, sticker_id: 369239263222822 } }] }))
    expect(event).toMatchObject({ kind: 'message', type: 'sticker' })
    expect(event).not.toHaveProperty('media')
  })

  it('an attachment with no URL (view-once media has none) has no media', () => {
    const [event] = parse(messaging(object, { attachments: [{ type: 'image', payload: {} }] }))
    expect(event).toMatchObject({ kind: 'message', type: 'image' })
    expect(event).not.toHaveProperty('media')
  })

  it('a plain text message has no media', () => {
    const [event] = parse(messaging(object, { text: 'مرحبا' }))
    expect(event).not.toHaveProperty('media')
  })

  it('the log’s view of the delivery carries no URL', () => {
    const shape = JSON.stringify(deliveryShape(messaging(object, { attachments: [{ type: 'audio', payload: { url: SECRET_URL } }] })))
    expect(shape).not.toContain('never-logged')
    expect(shape).not.toContain('lookaside')
  })
})
