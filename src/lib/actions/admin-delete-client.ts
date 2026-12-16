'use server'

import type { SupabaseClient } from '@supabase/supabase-js'
import { revalidatePath } from 'next/cache'
import { getSession, isImpersonating } from '@/lib/auth/session'
import { isSuperAdmin } from '@/lib/auth/permissions'
import { createAdminClient } from '@/lib/supabase/admin'
import { unsubscribeChannelStrict, type StrictOutcome } from '@/lib/meta/unsubscribe'
import { UUID_PATTERN } from '@/lib/types/clients'
import { confirmsName } from '@/lib/confirm-name'
import { KNOWLEDGE_BUCKET } from '@/lib/types/knowledge'
import type {
  DeleteClientError,
  DeleteClientPlan,
  CustomerDeletionPreview,
  DeleteClientResult,
  DeleteOrganizationPlan,
  MetaChannelFailure,
  PreviewClientDeletionResult,
  PreviewCustomerDeletionResult,
  PreviewOrganizationDeletionResult,
} from '@/lib/types/admin-delete-client'
import { errorForLog } from '@/lib/log'

/**
 * DELETING A CLIENT FOR GOOD (2026-12-15). Super admin only, checked here and
 * again inside admin_delete_client (which only the service role can call).
 *
 * The order is the point:
 *   1. who is asking, and is it a client that may be deleted (the dry run)
 *   2. take every Meta channel off Meta. ONE that cannot be detached stops
 *      everything: deleting first would leave Meta delivering webhooks for a
 *      client that is gone
 *   3. list the client's files in storage (a failure here stops everything too)
 *   4. admin_delete_client: ONE transaction, which also deletes the
 *      accounts. A failure anywhere in it commits nothing and names the step
 *   5. remove the files. This cannot be part of the transaction; what is
 *      left is recorded on the deleted_clients row, never lost
 */

const META_OK: StrictOutcome[] = ['unsubscribed', 'kept', 'already_detached', 'not_meta']
const META_TYPES = ['facebook', 'instagram', 'whatsapp']
const REMOVE_BATCH = 100
const LIST_PAGE = 1000
/** A guard against a listing that never ends */
const MAX_OBJECTS = 20_000

type Gate = { ok: true; actorId: string; admin: SupabaseClient } | { ok: false; error: DeleteClientError }

async function gate(clientId: string): Promise<Gate> {
  if (await isImpersonating()) return { ok: false, error: 'impersonating' }
  const { profile } = await getSession()
  if (!profile) return { ok: false, error: 'unauthorized' }
  if (!isSuperAdmin(profile.role)) return { ok: false, error: 'forbidden' }
  if (!UUID_PATTERN.test(clientId)) return { ok: false, error: 'invalidId' }
  return { ok: true, actorId: profile.id, admin: createAdminClient() }
}

/** The database's refusals, in the words admin_delete_client raises them in */
function errorOf(message: string | undefined): { error: DeleteClientError; step?: string } {
  const refused = /^refused:(\w+)/.exec(message ?? '')
  if (refused) {
    switch (refused[1]) {
      case 'not_found':
        return { error: 'notFound' }
      case 'protected':
        return { error: 'protected' }
      case 'name_mismatch':
        return { error: 'nameMismatch' }
      case 'not_super_admin':
        return { error: 'forbidden' }
      case 'meta_not_unsubscribed':
        return { error: 'metaNotDetached' }
      case 'clients_changed':
        return { error: 'clientsChanged' }
      case 'direct_has_client':
        return { error: 'directHasClient' }
    }
  }
  const failed = /^delete_client_failed\|([\w]+)\|/.exec(message ?? '')
  return { error: 'failed', step: failed?.[1] }
}

/** What deleting the client would remove. Writes nothing. */
export async function previewClientDeletion(clientId: string): Promise<PreviewClientDeletionResult> {
  const checked = await gate(clientId)
  if (!checked.ok) return checked

  const { data, error } = await checked.admin.rpc('admin_delete_client', { p_client_id: clientId, p_actor: checked.actorId, p_dry_run: true })
  if (error) {
    console.error('[admin/delete-client] preview', errorForLog(error))
    return { ok: false, ...errorOf(error.message) }
  }
  if (!data) return { ok: false, error: 'notFound' }
  // A protected client still previews: the plan says so, and the delete refuses
  return { ok: true, plan: data as DeleteClientPlan }
}

/** Every object under `<clientId>/`, found by walking the folders (documents are `<client>/<document>/<name>`) */
async function listClientObjects(admin: SupabaseClient, clientId: string): Promise<string[] | null> {
  const found: string[] = []
  const queue = [clientId]
  while (queue.length > 0) {
    const folder = queue.shift()!
    for (let offset = 0; ; offset += LIST_PAGE) {
      const { data, error } = await admin.storage.from(KNOWLEDGE_BUCKET).list(folder, { limit: LIST_PAGE, offset })
      if (error || !data) {
        console.error('[admin/delete-client] storage list', errorForLog(error))
        return null
      }
      for (const entry of data) {
        // A folder has no id; an object does
        if (entry.id) found.push(`${folder}/${entry.name}`)
        else queue.push(`${folder}/${entry.name}`)
      }
      if (found.length > MAX_OBJECTS) return null
      if (data.length < LIST_PAGE) break
    }
  }
  return found
}

async function removeObjects(admin: SupabaseClient, paths: string[]): Promise<string[]> {
  const left: string[] = []
  for (let i = 0; i < paths.length; i += REMOVE_BATCH) {
    const batch = paths.slice(i, i + REMOVE_BATCH)
    const { error } = await admin.storage.from(KNOWLEDGE_BUCKET).remove(batch)
    if (error) {
      console.error('[admin/delete-client] storage remove', errorForLog(error))
      left.push(...batch)
    }
  }
  return left
}

/** Takes every Meta channel off Meta. One at a time: a failing channel is reported with the ones before it */
async function detachFromMeta(admin: SupabaseClient, channels: DeleteClientPlan['channels'], acknowledgeNoToken: string[] = []) {
  const acknowledged = new Set(acknowledgeNoToken)
  const meta: { channel_id: string; outcome: string }[] = []
  const failures: MetaChannelFailure[] = []
  for (const channel of channels.filter((c) => META_TYPES.includes(c.type))) {
    const result = await unsubscribeChannelStrict(admin, { id: channel.id, type: channel.type, external_id: channel.external_id })
    if (META_OK.includes(result.outcome)) meta.push({ channel_id: channel.id, outcome: result.outcome })
    else if (result.outcome === 'not_possible' && acknowledged.has(channel.id)) meta.push({ channel_id: channel.id, outcome: 'acknowledged_no_token' })
    else failures.push({ channelId: channel.id, type: channel.type, outcome: result.outcome })
  }
  return { meta, failures }
}

/** Removes the files after the commit; what is left is recorded on the tombstone row */
async function removeFiles(admin: SupabaseClient, objects: string[], column: 'client_id' | 'organization_id', id: string): Promise<number> {
  if (objects.length === 0) return 0
  const left = await removeObjects(admin, objects)
  let update = admin
    .from('deleted_clients')
    .update({ pending_cleanup: left.length > 0 ? { storage: left, reason: 'remove_failed' } : {} })
    .eq(column, id)
  if (column === 'organization_id') update = update.eq('kind', 'organization')
  const { error } = await update
  if (error) console.error('[admin/delete-client] cleanup not recorded', errorForLog(error))
  return left.length
}

export async function deleteClientPermanently(input: {
  clientId: string
  /** What the admin typed: must equal the client's name exactly */
  confirmName: string
  /** Channels with no stored token or object id (nothing to ask Meta) that the admin accepted leaving as they are */
  acknowledgeNoToken?: string[]
}): Promise<DeleteClientResult> {
  const checked = await gate(input.clientId)
  if (!checked.ok) return checked
  const { admin, actorId } = checked

  const preview = await admin.rpc('admin_delete_client', { p_client_id: input.clientId, p_actor: actorId, p_dry_run: true })
  if (preview.error) {
    console.error('[admin/delete-client] plan', errorForLog(preview.error))
    return { ok: false, ...errorOf(preview.error.message) }
  }
  if (!preview.data) return { ok: false, error: 'notFound' }
  const plan = preview.data as DeleteClientPlan
  // Checked here too so that nothing is asked of Meta for a client that will be refused anyway
  if (plan.protected) return { ok: false, error: 'protected' }
  if (!confirmsName(input.confirmName, plan.client.name)) return { ok: false, error: 'nameMismatch' }

  // 2. Meta, before any row goes
  const { meta, failures } = await detachFromMeta(admin, plan.channels, input.acknowledgeNoToken)
  if (failures.length > 0) return { ok: false, error: 'metaNotDetached', channels: failures }

  // 3. Files
  const objects = await listClientObjects(admin, input.clientId)
  if (!objects) return { ok: false, error: 'storageList' }

  // 4. The transaction
  const { data, error } = await admin.rpc('admin_delete_client', {
    p_client_id: input.clientId,
    p_actor: actorId,
    p_dry_run: false,
    p_confirm_name: plan.client.name,
    p_meta: meta,
    p_storage: objects,
  })
  if (error) {
    console.error('[admin/delete-client] delete', errorForLog(error))
    return { ok: false, ...errorOf(error.message) }
  }
  const counts = (data as { counts: Record<string, number> }).counts

  // 5. Files: after the commit, because storage is not a database
  const storageLeft = await removeFiles(admin, objects, 'client_id', input.clientId)

  revalidatePath('/[locale]/admin', 'layout')
  return { ok: true, counts, storageLeft }
}

/** What deleting the organization would remove, its clients included. Writes nothing. */
export async function previewOrganizationDeletion(organizationId: string): Promise<PreviewOrganizationDeletionResult> {
  const checked = await gate(organizationId)
  if (!checked.ok) return checked

  const { data, error } = await checked.admin.rpc('admin_delete_organization', { p_org_id: organizationId, p_actor: checked.actorId, p_dry_run: true })
  if (error) {
    console.error('[admin/delete-organization] preview', errorForLog(error))
    return { ok: false, ...errorOf(error.message) }
  }
  if (!data) return { ok: false, error: 'notFound' }
  return { ok: true, plan: data as DeleteOrganizationPlan }
}

/** An organization and its clients, in the client delete's order: refusals, Meta, files listed, one transaction, files removed */
export async function deleteOrganizationPermanently(input: {
  organizationId: string
  /** What the admin typed: must equal the organization's name exactly */
  confirmName: string
  /** The clients the admin saw in the preview and agreed to delete with it */
  clientIds: string[]
  acknowledgeNoToken?: string[]
}): Promise<DeleteClientResult> {
  const checked = await gate(input.organizationId)
  if (!checked.ok) return checked
  const { admin, actorId } = checked

  const preview = await admin.rpc('admin_delete_organization', { p_org_id: input.organizationId, p_actor: actorId, p_dry_run: true })
  if (preview.error) {
    console.error('[admin/delete-organization] plan', errorForLog(preview.error))
    return { ok: false, ...errorOf(preview.error.message) }
  }
  if (!preview.data) return { ok: false, error: 'notFound' }
  const plan = preview.data as DeleteOrganizationPlan
  if (plan.protected) return { ok: false, error: 'protected' }
  if (!confirmsName(input.confirmName, plan.organization.name)) return { ok: false, error: 'nameMismatch' }
  if (plan.organization.org_type === 'direct' && plan.clients.length > 0) return { ok: false, error: 'directHasClient' }
  const current = plan.clients.map((c) => c.client.id).sort()
  if (current.join() !== [...input.clientIds].sort().join()) return { ok: false, error: 'clientsChanged' }

  const { meta, failures } = await detachFromMeta(admin, plan.clients.flatMap((c) => c.channels), input.acknowledgeNoToken)
  if (failures.length > 0) return { ok: false, error: 'metaNotDetached', channels: failures }

  const objects: string[] = []
  for (const clientId of current) {
    const found = await listClientObjects(admin, clientId)
    if (!found) return { ok: false, error: 'storageList' }
    objects.push(...found)
  }

  const { data, error } = await admin.rpc('admin_delete_organization', {
    p_org_id: input.organizationId,
    p_actor: actorId,
    p_dry_run: false,
    p_confirm_name: plan.organization.name,
    p_client_ids: input.clientIds,
    p_meta: meta,
    p_storage: objects,
  })
  if (error) {
    console.error('[admin/delete-organization] delete', errorForLog(error))
    return { ok: false, ...errorOf(error.message) }
  }

  const storageLeft = await removeFiles(admin, objects, 'organization_id', input.organizationId)
  revalidatePath('/[locale]/admin', 'layout')
  return { ok: true, counts: (data as { counts: Record<string, number> }).counts, storageLeft }
}

/*
 * THE CUSTOMERS LIST: ONE ROW IS ONE ORGANIZATION. An agency's row deletes the
 * agency with its clients; a direct business's row deletes its client (which
 * takes the organization with it). The name asked for is the row's.
 */

type Customer = { name: string; slug: string; org_type: 'agency' | 'direct' }

async function customer(admin: SupabaseClient, organizationId: string) {
  const { data: org, error } = await admin.from('organizations').select('name, slug, org_type').eq('id', organizationId).maybeSingle<Customer>()
  if (error) throw error
  if (!org) return null
  const { data: clients, error: clientsError } = await admin.from('clients').select('id').eq('organization_id', organizationId).returns<{ id: string }[]>()
  if (clientsError) throw clientsError
  // The one client of a direct business, when it has one
  return { org, directClientId: org.org_type === 'direct' && clients.length === 1 ? clients[0].id : null }
}

export async function previewCustomerDeletion(organizationId: string): Promise<PreviewCustomerDeletionResult> {
  const checked = await gate(organizationId)
  if (!checked.ok) return checked
  const found = await customer(checked.admin, organizationId)
  if (!found) return { ok: false, error: 'notFound' }
  const { org, directClientId } = found

  let preview: Omit<CustomerDeletionPreview, 'name' | 'slug' | 'orgType' | 'files'>
  if (directClientId) {
    const result = await previewClientDeletion(directClientId)
    if (!result.ok) return result
    const { plan } = result
    preview = {
      protected: plan.protected,
      orphaned: plan.orphaned,
      clients: [{ id: plan.client.id, name: plan.client.name }],
      counts: plan.counts,
      kept: plan.kept,
      users: plan.users,
      channels: plan.channels,
    }
  } else {
    const result = await previewOrganizationDeletion(organizationId)
    if (!result.ok) return result
    const { plan } = result
    const counts: Record<string, number> = { ...plan.counts, clients: plan.clients.length }
    for (const client of plan.clients) {
      for (const [table, n] of Object.entries(client.counts)) {
        // The organization's own list of accounts is the whole one; `clients` is counted above
        if (table !== 'users' && table !== 'clients' && table !== 'organizations') counts[table] = (counts[table] ?? 0) + n
      }
    }
    preview = {
      protected: plan.protected,
      orphaned: plan.orphaned,
      clients: plan.clients.map((c) => ({ id: c.client.id, name: c.client.name })),
      counts,
      kept: plan.kept,
      users: plan.users,
      channels: plan.clients.flatMap((c) => c.channels),
    }
  }

  let files = 0
  for (const client of preview.clients) {
    const objects = await listClientObjects(checked.admin, client.id)
    if (!objects) return { ok: false, error: 'storageList' }
    files += objects.length
  }
  return { ok: true, preview: { ...preview, name: org.name, slug: org.slug, orgType: org.org_type, files } }
}

export async function deleteCustomer(input: {
  organizationId: string
  /** What the admin typed: the row's name, as it looks */
  confirmName: string
  /** The clients the preview listed */
  clientIds: string[]
  acknowledgeNoToken?: string[]
}): Promise<DeleteClientResult> {
  const checked = await gate(input.organizationId)
  if (!checked.ok) return checked
  const found = await customer(checked.admin, input.organizationId)
  if (!found) return { ok: false, error: 'notFound' }
  const { org, directClientId } = found
  if (!confirmsName(input.confirmName, org.name, org.slug)) return { ok: false, error: 'nameMismatch' }

  const acknowledgeNoToken = input.acknowledgeNoToken
  if (directClientId) {
    if (input.clientIds.join() !== directClientId) return { ok: false, error: 'clientsChanged' }
    const preview = await previewClientDeletion(directClientId)
    if (!preview.ok) return preview
    return deleteClientPermanently({ clientId: directClientId, confirmName: preview.plan.client.name, acknowledgeNoToken })
  }
  return deleteOrganizationPermanently({ organizationId: input.organizationId, confirmName: org.name, clientIds: input.clientIds, acknowledgeNoToken })
}

/** Which rows of the customers list cannot be deleted, and why (deletion_protections) */
export async function getProtectedOrganizations(): Promise<Record<string, string>> {
  const { profile } = await getSession()
  if (!profile || !isSuperAdmin(profile.role)) return {}
  const admin = createAdminClient()

  const { data: protections, error } = await admin
    .from('deletion_protections')
    .select('client_id, email, organization_id, reason')
    .returns<{ client_id: string | null; email: string | null; organization_id: string | null; reason: string }[]>()
  if (error) throw new Error(`Failed to load deletion protections: ${error.code}`)

  const reasons: Record<string, string> = {}
  for (const protection of protections) {
    if (protection.organization_id) reasons[protection.organization_id] = protection.reason
    else {
      const query = protection.client_id
        ? admin.from('clients').select('organization_id').eq('id', protection.client_id)
        : // ilike for the case only: the address's own % and _ are escaped
          admin.from('users').select('organization_id').ilike('email', protection.email!.replace(/[\\%_]/g, '\\$&'))
      const { data, error: lookupError } = await query.returns<{ organization_id: string | null }[]>()
      if (lookupError) throw new Error(`Failed to load protected customers: ${lookupError.code}`)
      for (const row of data) if (row.organization_id) reasons[row.organization_id] ??= protection.reason
    }
  }
  return reasons
}
