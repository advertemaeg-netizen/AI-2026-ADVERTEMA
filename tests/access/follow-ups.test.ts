import { createClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createUser, seedClient, serviceClient, userClient } from '../harness/helpers'
import { signJwt } from '../harness/jwt'

/**
 * conversation_follow_ups (20261130100000) IS THE JOB'S ALONE: the service
 * role reads and writes it, and nobody signed in or out can, not even an
 * admin of the client it is about. The settings that switch follow-ups on are
 * the client's admins' to change, and the activation time is not theirs to set.
 */

const anon = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, signJwt({ role: 'anon', iss: 'supabase' }), { auth: { persistSession: false, autoRefreshToken: false } })

async function claimed() {
  const seeded = await seedClient()
  const { data: conversation } = await seeded.supabase.from('conversations').insert({ client_id: seeded.clientId, channel_id: seeded.channelId }).select('id').single<{ id: string }>()
  const { data, error } = await seeded.supabase
    .from('conversation_follow_ups')
    .insert({ conversation_id: conversation!.id, client_id: seeded.clientId, number: 1, customer_message_seq: 1 })
    .select('id')
    .single<{ id: string }>()
  if (error) throw new Error(error.message)
  return { ...seeded, conversationId: conversation!.id, followUpId: data.id }
}

describe('the follow-ups table', () => {
  // That the same follow-up cannot be claimed twice is tests/meta/follow-up.test.ts ("two runs at once"): a statement
  // the database refuses on a unique key drops this project's one connection (pglite#958), so it is not asserted here
  it('is the service role’s: the second follow-up after a message, and a first after a new message, are rows of their own', async () => {
    const { supabase, conversationId, clientId } = await claimed()
    expect((await supabase.from('conversation_follow_ups').insert({ conversation_id: conversationId, client_id: clientId, number: 2, customer_message_seq: 1 })).error).toBeNull()
    expect((await supabase.from('conversation_follow_ups').insert({ conversation_id: conversationId, client_id: clientId, number: 1, customer_message_seq: 2 })).error).toBeNull()
  })

  it.each(['org_admin', 'client_admin', 'team_member'] as const)('is closed to a signed-in %s of the organisation: no read, no insert, no update, no delete', async (role) => {
    const { organizationId, conversationId, clientId, followUpId } = await claimed()
    const user = await createUser(role, organizationId, role)
    const db = userClient(user.id)

    const read = await db.from('conversation_follow_ups').select('id').eq('id', followUpId)
    expect(read.data ?? []).toEqual([])
    expect((await db.from('conversation_follow_ups').insert({ conversation_id: conversationId, client_id: clientId, number: 2, customer_message_seq: 1 })).error).not.toBeNull()
    await db.from('conversation_follow_ups').update({ outcome: 'sent' }).eq('id', followUpId)
    await db.from('conversation_follow_ups').delete().eq('id', followUpId)
    const { data: still } = await serviceClient().from('conversation_follow_ups').select('outcome').eq('id', followUpId)
    expect(still).toEqual([{ outcome: null }])
  })

  it('is closed to someone who is not signed in', async () => {
    const { followUpId, conversationId, clientId } = await claimed()
    const db = anon()
    expect((await db.from('conversation_follow_ups').select('id').eq('id', followUpId)).data ?? []).toEqual([])
    expect((await db.from('conversation_follow_ups').insert({ conversation_id: conversationId, client_id: clientId, number: 2, customer_message_seq: 1 })).error).not.toBeNull()
  })

  it('goes with its conversation', async () => {
    const { supabase, conversationId, followUpId } = await claimed()
    await supabase.from('conversations').delete().eq('id', conversationId)
    expect((await supabase.from('conversation_follow_ups').select('id').eq('id', followUpId)).data).toEqual([])
  })
})
