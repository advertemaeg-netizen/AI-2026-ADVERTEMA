/** What deleting a client would remove, as admin_delete_client(…, dry_run) reports it */
export type DeleteClientPlan = {
  client: { id: string; name: string }
  organization: { id: string; name: string; org_type: 'agency' | 'direct'; delete: boolean; other_clients: number }
  /** Why this client cannot be deleted (a deletion_protections reason), or null */
  protected: string | null
  /** No account belongs to this client any more (its auth user was deleted by hand): an orphan */
  orphaned: boolean
  /** Rows per table that the delete removes */
  counts: Record<string, number>
  /** Rows kept on purpose */
  kept: { ai_usage: number; invoices: number }
  users: { id: string; email: string | null; role: string; organization_id: string | null; action: 'delete' | 'detach'; reason: string | null }[]
  channels: { id: string; type: string; external_id: string | null; has_token: boolean }[]
  storage_prefix: string
}

export type DeleteClientError =
  | 'unauthorized'
  | 'forbidden'
  | 'impersonating'
  | 'invalidId'
  | 'notFound'
  | 'protected'
  | 'nameMismatch'
  /** A Meta channel could not be taken off Meta: nothing was deleted (see `channels`) */
  | 'metaNotDetached'
  /** The organization's clients are not the ones shown in the preview */
  | 'clientsChanged'
  /** A direct business is deleted as a client, not as an organization */
  | 'directHasClient'
  /** The client's files could not be listed: nothing was deleted */
  | 'storageList'
  /** The database refused or a step failed: nothing was deleted (see `step`) */
  | 'failed'

export type MetaChannelFailure = { channelId: string; type: string; outcome: string }

export type PreviewClientDeletionResult = { ok: true; plan: DeleteClientPlan } | { ok: false; error: DeleteClientError }

export type DeleteClientResult =
  | {
      ok: true
      /** Rows actually removed, per table */
      counts: Record<string, number>
      /** Storage objects that could not be removed (recorded on the deleted_clients row); 0 when all went */
      storageLeft: number
    }
  | { ok: false; error: DeleteClientError; step?: string; channels?: MetaChannelFailure[] }

/** What deleting an organization would remove: its clients' plans, and what is only the organization's */
export type DeleteOrganizationPlan = {
  organization: { id: string; name: string; org_type: 'agency' | 'direct' }
  protected: string | null
  orphaned: boolean
  clients: DeleteClientPlan[]
  /** Organization-level rows; each client's are in its own plan */
  counts: Record<string, number>
  kept: { ai_usage: number; invoices: number }
  users: DeleteClientPlan['users']
}

export type PreviewOrganizationDeletionResult = { ok: true; plan: DeleteOrganizationPlan } | { ok: false; error: DeleteClientError }

/** One row of the customers list, as deleting it would go: an agency with its clients, or a direct business */
export type CustomerDeletionPreview = {
  name: string
  slug: string
  orgType: 'agency' | 'direct'
  protected: string | null
  orphaned: boolean
  clients: { id: string; name: string }[]
  /** Rows per table that go, all clients together */
  counts: Record<string, number>
  kept: { ai_usage: number; invoices: number }
  users: DeleteClientPlan['users']
  channels: DeleteClientPlan['channels']
  /** Storage objects that would be removed */
  files: number
}

export type PreviewCustomerDeletionResult = { ok: true; preview: CustomerDeletionPreview } | { ok: false; error: DeleteClientError }
