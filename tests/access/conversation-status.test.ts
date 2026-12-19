import { createClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createUser, seedClient, serviceClient, userClient } from '../harness/helpers'
import { signJwt } from '../harness/jwt'

/**
 * WHO MAY READ AND CLEAR A CONVERSATION'S STATUS (20261129100000). The new
 * columns sit on conversations and follow its row policies; the functions are
 * security invoker, so they see what the caller sees and no more.
 */

// A real anon token, as the browser holds before sign-in: refused by the grants, not by a bad signature
const anon = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, signJwt({ role: 'anon', iss: 'supabase' }), { auth: { persistSession: false, autoRefreshToken: false } })

async function upsetConversation() {
  const seeded = await seedClient()
  const { data, error } = await seeded.supabase
    .from('conversations')
    .insert({ client_id: seeded.clientId, channel_id: seeded.channelId, upset_since: new Date().toISOString(), upset_message_seq: 1, numbers_sent_at: new Date().toISOString() })
    .select('id')
    .single<{ id: string }>()
  if (error) throw new Error(error.message)
  return { ...seeded, conversationId: data.id }
}

describe('the conversation status functions', () => {
  it('are refused to someone who is not signed in', async () => {
    const { conversationId } = await upsetConversation()
    const db = anon()
    for (const call of [
      db.rpc('conversation_status_counts'),
      db.rpc('conversation_alert_thresholds'),
      db.rpc('clear_conversation_upset', { p_conversation_id: conversationId }),
    ]) {
      const { data, error } = await call
      expect(error).not.toBeNull()
      expect(data).toBeNull()
    }
    const rows = await db.from('conversations').select('id, numbers_sent_at, upset_since, stage:conversation_stage, alert:conversation_alert').eq('id', conversationId)
    expect(rows.data ?? []).toEqual([])
  })

  it('show another organisation nothing, and its member cannot clear the alert', async () => {
    const { conversationId } = await upsetConversation()
    const elsewhere = await seedClient()
    const outsider = await createUser('org_admin', elsewhere.organizationId, 'Outsider')
    const db = userClient(outsider.id)

    const rows = await db.from('conversations').select('id, upset_since, numbers_sent_at, alert:conversation_alert').eq('id', conversationId)
    expect(rows.error).toBeNull()
    expect(rows.data).toEqual([])

    const counts = await db.rpc('conversation_status_counts')
    expect(counts.data).toEqual([{ kind: 'all', key: 'all', conversations: 0 }])

    const cleared = await db.rpc('clear_conversation_upset', { p_conversation_id: conversationId })
    expect(cleared.error).toBeNull()
    expect(cleared.data).toBe(false)
    const { data: still } = await serviceClient().from('conversations').select('upset_since, upset_cleared_by').eq('id', conversationId).single<{ upset_since: string | null; upset_cleared_by: string | null }>()
    expect(still!.upset_since).not.toBeNull()
    expect(still!.upset_cleared_by).toBeNull()
  })

  it('let a member of the organisation read the status and clear the alert, recorded under their own id', async () => {
    const { conversationId, organizationId } = await upsetConversation()
    const member = await createUser('org_admin', organizationId, 'Member')
    const db = userClient(member.id)

    const { data: row } = await db.from('conversations').select('stage:conversation_stage, alert:conversation_alert').eq('id', conversationId).single<{ stage: string; alert: string }>()
    expect(row).toEqual({ stage: 'numbers_sent', alert: 'upset' })

    const cleared = await db.rpc('clear_conversation_upset', { p_conversation_id: conversationId })
    expect(cleared.data).toBe(true)
    const { data: after } = await serviceClient().from('conversations').select('upset_since, upset_cleared_by').eq('id', conversationId).single<{ upset_since: string | null; upset_cleared_by: string | null }>()
    expect(after).toEqual({ upset_since: null, upset_cleared_by: member.id })
  })
})
