import path from 'node:path'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * RESETS ONE CLIENT TO A CLEAN START, KEEPING ITS SETUP (2026-12-17). For a
 * client that is going live after setup testing: what its testing left behind
 * goes; its channels (tokens included: no reconnect), bot settings, knowledge
 * base, branches, team, subscription and plan stay.
 *
 *   npm run reset:client -- --client=<client id>            dry run: counts per table, writes nothing
 *   npm run reset:client -- --client=<client id> --write    acts, in one transaction
 *
 * Counts only: no conversation, message, lead or comment is ever read, only
 * counted. The client's id and stored name are printed first, to be read
 * against the one meant.
 *
 * WHAT GOES: conversations (their messages and needs-a-person marks go with
 * them), leads (their lead events and appointments go with them), the comment
 * records of its channels (meta_comment_replies), what its comments tab did
 * (meta_comment_actions), and its own usage alerts. The monthly message count
 * (client_subscriptions.messages_used, and lead_capture_used) goes back to 0:
 * it lives on the subscription row, not in ai_usage, and nothing else on that
 * row is written.
 *
 * WHAT STAYS: ai_usage, every row and its cost, always (its link to a deleted
 * conversation becomes null, by the foreign key's own rule); channels and
 * their secrets; bot settings; knowledge documents; branches; team; the
 * subscription's plan, status, trial and dates. Also left alone:
 * processed_meta_messages (Meta's ids, no text, no person), which keeps a
 * redelivered old message from being answered twice.
 *
 * THE DRY RUN counts through the API and needs nothing applied. --write calls
 * admin_reset_client (supabase/migrations/20261127100000), which does all of it
 * in one transaction and checks, before it returns, that what must stay is
 * exactly as it was: a difference undoes everything. This script then counts
 * again and stops with an error if anything is left or anything kept moved.
 *
 * Keys come from .env.local, never from this file.
 */

try {
  process.loadEnvFile(path.join(process.cwd(), '.env.local'))
} catch {
  // already in the environment
}

type Admin = ReturnType<typeof createAdminClient>
type Result = { data: unknown; error: { message: string; code?: string } | null; count?: number | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function counted({ error, count }: Result, what: string): number {
  if (error) throw new Error(`${what}: ${error.code ?? ''} ${error.message}`)
  if (typeof count !== 'number') throw new Error(`${what}: no count returned`)
  return count
}

function args() {
  const client = process.argv.find((a) => a.startsWith('--client='))?.slice('--client='.length).trim()
  if (!client || !UUID.test(client)) throw new Error('give the client id: --client=<uuid>')
  return { clientId: client.toLowerCase(), write: process.argv.includes('--write') }
}

type Found = { id: string; name: string; status: string; organization: string; orgType: string }

async function findClient(admin: Admin, clientId: string): Promise<Found> {
  const { data, error } = await admin.from('clients').select('id, name, status, organizations(name, org_type)').eq('id', clientId).maybeSingle()
  if (error) throw new Error(`looking up the client: ${error.message}`)
  if (!data) throw new Error(`no client has the id ${clientId}`)
  const org = (data as unknown as { organizations: { name: string; org_type: string } | null }).organizations
  return { id: data.id as string, name: data.name as string, status: data.status as string, organization: org?.name ?? '?', orgType: org?.org_type ?? '?' }
}

type Counts = {
  conversations: number
  messages: number
  markedForAPerson: number
  leads: number
  leadsWithAppointment: number
  leadEvents: number
  commentReplies: number
  commentActions: number
  usageAlerts: number
  // kept
  aiUsage: number
  channels: number
  channelSecrets: number
  botSettings: number
  knowledgeDocuments: number
  branches: number
  members: number
  messagesUsed: number | null
  leadCaptureUsed: number | null
  plan: string
}

async function counts(admin: Admin, clientId: string): Promise<Counts> {
  const head = { count: 'exact' as const, head: true }
  const { data: channelRows, error: channelError } = await admin.from('channels').select('id').eq('client_id', clientId)
  if (channelError) throw new Error(`reading its channels: ${channelError.message}`)
  const channelIds = (channelRows ?? []).map((c) => c.id as string)
  // An empty list would be read as "no filter" by some clients: with no channel there is nothing to count
  const byChannel = async <T extends string>(table: T) => (channelIds.length === 0 ? 0 : counted(await admin.from(table).select('channel_id', head).in('channel_id', channelIds), `counting ${table}`))
  const { data: sub, error: subError } = await admin.from('client_subscriptions').select('messages_used, lead_capture_used, status, plans(name)').eq('client_id', clientId).maybeSingle()
  if (subError) throw new Error(`reading the subscription: ${subError.message}`)
  const plan = (sub as unknown as { plans: { name: string } | null; status: string } | null)
  return {
    conversations: counted(await admin.from('conversations').select('id', head).eq('client_id', clientId), 'counting conversations'),
    messages: counted(await admin.from('messages').select('id, conversations!inner(client_id)', head).eq('conversations.client_id', clientId), 'counting messages'),
    markedForAPerson: counted(await admin.from('conversations').select('id', head).eq('client_id', clientId).not('needs_human_since', 'is', null), 'counting marked conversations'),
    leads: counted(await admin.from('leads').select('id', head).eq('client_id', clientId), 'counting leads'),
    leadsWithAppointment: counted(await admin.from('leads').select('id', head).eq('client_id', clientId).not('appointment_at', 'is', null), 'counting appointments'),
    leadEvents: counted(await admin.from('lead_events').select('id, leads!inner(client_id)', head).eq('leads.client_id', clientId), 'counting lead events'),
    commentReplies: await byChannel('meta_comment_replies'),
    commentActions: counted(await admin.from('meta_comment_actions').select('id', head).eq('client_id', clientId), 'counting comment actions'),
    usageAlerts: counted(await admin.from('usage_alerts').select('id', head).eq('client_id', clientId), 'counting usage alerts'),
    aiUsage: counted(await admin.from('ai_usage').select('id', head).eq('client_id', clientId), 'counting ai_usage'),
    channels: channelIds.length,
    channelSecrets: await byChannel('channel_secrets'),
    botSettings: counted(await admin.from('bot_settings').select('client_id', head).eq('client_id', clientId), 'counting bot settings'),
    knowledgeDocuments: counted(await admin.from('knowledge_documents').select('id', head).eq('client_id', clientId), 'counting knowledge documents'),
    branches: counted(await admin.from('branches').select('id', head).eq('client_id', clientId), 'counting branches'),
    members: counted(await admin.from('client_members').select('user_id', head).eq('client_id', clientId), 'counting team'),
    messagesUsed: (sub as { messages_used?: number } | null)?.messages_used ?? null,
    leadCaptureUsed: (sub as { lead_capture_used?: number } | null)?.lead_capture_used ?? null,
    plan: plan?.plans ? `${plan.plans.name} (${plan.status})` : 'none',
  }
}

function print(label: string, c: Counts) {
  console.log(`
${label}
  conversations              ${c.conversations}   their messages: ${c.messages}; marked for a person: ${c.markedForAPerson}
  leads                      ${c.leads}   their lead events: ${c.leadEvents}; with an appointment: ${c.leadsWithAppointment}
  meta_comment_replies       ${c.commentReplies}
  meta_comment_actions       ${c.commentActions}
  usage_alerts               ${c.usageAlerts}
  messages counter           messages_used ${c.messagesUsed ?? 'n/a'}, lead_capture_used ${c.leadCaptureUsed ?? 'n/a'}   (set to 0 by --write)
KEPT, untouched
  ai_usage                   ${c.aiUsage} rows
  channels                   ${c.channels}   (secrets: ${c.channelSecrets})
  bot settings ${c.botSettings} · knowledge documents ${c.knowledgeDocuments} · branches ${c.branches} · team members ${c.members}
  subscription               ${c.plan}`)
}

const KEPT: (keyof Counts)[] = ['aiUsage', 'channels', 'channelSecrets', 'botSettings', 'knowledgeDocuments', 'branches', 'members', 'plan']

async function main() {
  const { clientId, write } = args()
  const admin = createAdminClient()
  console.log(`database: ${new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).host}`)
  const client = await findClient(admin, clientId)
  console.log(`client ${client.id}\n  stored name   "${client.name}"\n  organization  "${client.organization}" (${client.orgType}), status ${client.status}`)

  const before = await counts(admin, clientId)
  print(write ? 'removing:' : 'WOULD REMOVE (dry run):', before)
  if (!write) {
    console.log('\ndry run: nothing written. Read the id and the name above against the client you mean, then add --write.')
    return
  }

  // The name must still be the one printed: the id is the confirmation, and it is read again
  const again = await findClient(admin, clientId)
  if (again.name !== client.name) throw new Error('the client changed under the run: refusing')

  const { data, error } = await admin.rpc('admin_reset_client', { p_client_id: clientId, p_dry_run: false })
  if (error) {
    if (error.code === 'PGRST202') throw new Error('admin_reset_client does not exist in this database: apply supabase/migrations/20261127100000_admin_reset_client.sql first. Nothing was changed')
    throw new Error(`admin_reset_client refused, and everything it did was undone: ${error.code ?? ''} ${error.message}`)
  }
  console.log('\nthe database answered:', JSON.stringify((data as { removed?: unknown; counter_after?: unknown }) && { removed: (data as { removed: unknown }).removed, counter_after: (data as { counter_after: unknown }).counter_after }))

  const after = await counts(admin, clientId)
  print('after:', after)
  const left = after.conversations + after.messages + after.leads + after.leadEvents + after.commentReplies + after.commentActions + after.usageAlerts
  if (left !== 0) throw new Error('rows are left: stop and report')
  const moved = KEPT.filter((key) => after[key] !== before[key])
  if (moved.length > 0) throw new Error(`these were meant to stay and changed: ${moved.join(', ')}. Stop and report`)
  console.log('\ndone: the inbox, leads, appointments and comment records are empty; ai_usage, channels and setup untouched.')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
