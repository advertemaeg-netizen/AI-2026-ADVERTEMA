import path from 'node:path'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * HOW EACH INSTAGRAM CHANNEL IS DOING, FROM THE DATABASE ALONE (2026-12-19).
 *
 *   npm run ig:health
 *
 * READ-ONLY: it selects and counts, and has no flag that writes. Per
 * Instagram channel: the client's name, whether the channel is live, when it
 * was connected, when the last message from a person was stored, and for
 * each of the last 7 days (UTC) the messages from people stored against the
 * events Meta delivered and we claimed.
 *
 * NO message text, no customer name or id and no token is read or printed:
 * the queries ask for counts and one timestamp, never for content.
 *
 * THE LIMIT OF WHAT THE DATABASE KNOWS. The only record of a delivery is
 * processed_meta_messages (one row per claimed event id: messages, echoes and
 * reactions, with the channel and the time). There is no table of drops and
 * their reasons: a delivery that found no channel, or a channel that was not
 * live, leaves nothing here. Those are in the container log, one JSON line per
 * delivery (tag [webhook/meta]); docs/ or the report that came with this
 * script gives the command that counts them by outcome.
 *
 * "claimed" counts include the account's own echoes and reactions, which are
 * not stored as a person's message, so claimed is never expected to equal
 * stored; a day with claimed far above stored + echoes is the one to read in
 * the log.
 */

try {
  process.loadEnvFile(path.join(process.cwd(), '.env.local'))
} catch {
  // already in the environment
}

type Admin = ReturnType<typeof createAdminClient>
const DAYS = 7
const head = { count: 'exact' as const, head: true }

type ChannelRow = {
  id: string
  is_active: boolean | null
  created_at: string | null
  external_id: string | null
  clients: { name: string; status: string } | null
}

const dayStart = (offset: number) => {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() - offset)
  return d
}

function counted(result: { count: number | null; error: { message: string } | null }, what: string): number {
  if (result.error) throw new Error(`${what}: ${result.error.message}`)
  return result.count ?? 0
}

async function storedFromPeople(admin: Admin, channelId: string, from: Date, to: Date | null) {
  let query = admin.from('messages').select('id, conversations!inner(channel_id)', head).eq('conversations.channel_id', channelId).eq('role', 'user').gte('created_at', from.toISOString())
  if (to) query = query.lt('created_at', to.toISOString())
  return counted(await query, 'counting stored messages')
}

async function claimed(admin: Admin, channelId: string, from: Date, to: Date | null) {
  let query = admin.from('processed_meta_messages').select('message_id', head).eq('channel_id', channelId).gte('received_at', from.toISOString())
  if (to) query = query.lt('received_at', to.toISOString())
  return counted(await query, 'counting claimed events')
}

async function lastFromPerson(admin: Admin, channelId: string): Promise<string | null> {
  const { data, error } = await admin
    .from('messages')
    .select('created_at, conversations!inner(channel_id)')
    .eq('conversations.channel_id', channelId)
    .eq('role', 'user')
    .order('created_at', { ascending: false })
    .limit(1)
    .returns<{ created_at: string }[]>()
  if (error) throw new Error(`reading the last message time: ${error.message}`)
  return data[0]?.created_at ?? null
}

async function main() {
  const admin = createAdminClient()
  console.log(`database: ${new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).host}`)
  const { data, error } = await admin
    .from('channels')
    .select('id, is_active, created_at, external_id, clients(name, status)')
    .eq('type', 'instagram')
    .order('created_at', { ascending: true })
    .returns<ChannelRow[]>()
  if (error) throw new Error(`reading the channels: ${error.message}`)
  if (data.length === 0) {
    console.log('no Instagram channel')
    return
  }

  const withExternalId = new Map<string, number>()
  for (const row of data) if (row.external_id) withExternalId.set(row.external_id, (withExternalId.get(row.external_id) ?? 0) + 1)

  for (const channel of data) {
    const live = channel.is_active === true && channel.clients?.status === 'active'
    const twin = channel.external_id && (withExternalId.get(channel.external_id) ?? 0) > 1
    console.log(`\n${channel.clients?.name ?? '?'}`)
    console.log(`  channel ${channel.id}   ${live ? 'LIVE' : 'NOT LIVE (a message arriving now is not stored)'}   is_active ${channel.is_active}   client ${channel.clients?.status ?? '?'}`)
    console.log(`  connected ${channel.created_at ?? '?'}   external id ${channel.external_id ? 'set' : 'MISSING'}${twin ? '   SHARED with another channel row' : ''}`)
    console.log(`  last stored message from a person: ${(await lastFromPerson(admin, channel.id)) ?? 'none'}`)
    console.log('  day (UTC)     stored from people   events claimed')
    for (let offset = DAYS - 1; offset >= 0; offset--) {
      const from = dayStart(offset)
      const to = offset === 0 ? null : dayStart(offset - 1)
      const stored = await storedFromPeople(admin, channel.id, from, to)
      const events = await claimed(admin, channel.id, from, to)
      console.log(`  ${from.toISOString().slice(0, 10)}    ${String(stored).padStart(10)}   ${String(events).padStart(14)}`)
    }
  }
  console.log('\nDrop reasons are not in the database: read them from the container log (one [webhook/meta] line per delivery).')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
