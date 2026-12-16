'use client'

import { useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { toast } from 'sonner'
import { Loader2, Trash2 } from 'lucide-react'
import { useRouter } from '@/i18n/navigation'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { deleteCustomer, previewCustomerDeletion } from '@/lib/actions/admin-delete-client'
import { confirmTarget, confirmsName } from '@/lib/confirm-name'
import type { CustomerDeletionPreview, DeleteClientResult, MetaChannelFailure } from '@/lib/types/admin-delete-client'

type Failure = { message: string; channels: MetaChannelFailure[] }

/**
 * Deletes a customer (a row of the customers list) for good. Opening it only
 * previews (a dry run); the delete needs the name typed. A protected customer
 * shows the action disabled, with the reason.
 */
export function DeleteCustomerButton({
  organizationId,
  organizationName,
  protectedReason,
}: {
  organizationId: string
  organizationName: string
  protectedReason?: string
}) {
  const t = useTranslations('admin.deleteClient')
  const tCommon = useTranslations('common')
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<CustomerDeletionPreview | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [typed, setTyped] = useState('')
  const [acknowledged, setAcknowledged] = useState<string[]>([])
  const [isLoading, startLoading] = useTransition()
  const [isDeleting, startDeleting] = useTransition()

  function explain(result: Extract<DeleteClientResult, { ok: false }>): Failure {
    const message =
      result.error === 'metaNotDetached'
        ? t('metaBlocked')
        : result.error === 'failed'
          ? t('stepFailed', { step: result.step ?? '?' })
          : result.error === 'forbidden' || result.error === 'impersonating'
            ? t(result.error)
            : result.error === 'nameMismatch'
              ? t('confirmMismatch')
              : t(`errors.${result.error}`)
    return { message, channels: result.channels ?? [] }
  }

  function show() {
    setOpen(true)
    setPreview(null)
    setFailure(null)
    setTyped('')
    setAcknowledged([])
    startLoading(async () => {
      try {
        const result = await previewCustomerDeletion(organizationId)
        if (result.ok) setPreview(result.preview)
        else setFailure(explain(result))
      } catch {
        setFailure({ message: t('errors.unknown'), channels: [] })
      }
    })
  }

  const matches = preview !== null && confirmsName(typed, preview.name, preview.slug)
  const canDelete = matches && !preview.protected && !isDeleting

  function remove(e: React.FormEvent) {
    e.preventDefault()
    if (!preview || !canDelete) return
    setFailure(null)
    startDeleting(async () => {
      try {
        const result = await deleteCustomer({
          organizationId,
          confirmName: typed,
          clientIds: preview.clients.map((c) => c.id),
          acknowledgeNoToken: acknowledged,
        })
        if (!result.ok) {
          setFailure(explain(result))
          return
        }
        if (result.storageLeft > 0) toast.warning(t('storageLeftover', { name: preview.name, count: result.storageLeft }))
        else toast.success(t('success', { name: preview.name }))
        setOpen(false)
        router.refresh()
      } catch {
        setFailure({ message: t('errors.unknown'), channels: [] })
      }
    })
  }

  const counts = preview ? Object.entries(preview.counts).filter(([, n]) => n > 0) : []
  const deleted = preview?.users.filter((u) => u.action === 'delete') ?? []
  const kept = preview?.users.filter((u) => u.action === 'detach') ?? []

  return (
    // Rows open the customer's page on click, and events leave the dialog's portal: none may reach the row
    <div className="grid justify-items-end gap-1" onClick={(e) => e.stopPropagation()}>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        onClick={show}
        disabled={Boolean(protectedReason)}
        aria-label={protectedReason ? t('protected', { reason: protectedReason }) : t('dryRunButton', { name: organizationName })}
      >
        <Trash2 />
        {tCommon('delete')}
      </Button>
      {protectedReason && <p className="max-w-40 text-xs whitespace-normal text-muted-foreground">{t('protected', { reason: protectedReason })}</p>}

      <Dialog open={open} onOpenChange={(next) => !isDeleting && setOpen(next)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto text-start whitespace-normal sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('title', { name: preview?.name ?? organizationName })}</DialogTitle>
            <DialogDescription>{t('warning')}</DialogDescription>
          </DialogHeader>

          {isLoading && (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {t('loading')}
            </div>
          )}

          {preview && (
            <form onSubmit={remove} className="grid gap-4">
              <section className="grid gap-1">
                <h3 className="font-medium">{t('dryRunResultHeading')}</h3>
                <ul className="text-muted-foreground">
                  {counts.map(([table, count]) => (
                    <li key={table}>{t('countRow', { label: t(`tables.${table}`), count })}</li>
                  ))}
                  <li>{t('countRow', { label: t('files'), count: preview.files })}</li>
                </ul>
                {preview.clients.length === 0 && preview.files === 0 && <p>{t('nothingElse')}</p>}
              </section>

              {preview.orgType === 'agency' && preview.clients.length > 0 && (
                <section className="grid gap-1">
                  <h3 className="font-medium">{t('businesses')}</h3>
                  <ul className="text-muted-foreground">
                    {preview.clients.map((client) => (
                      <li key={client.id} dir="auto">
                        {client.name}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {preview.orphaned && <p>{t('orphaned')}</p>}

              {deleted.length > 0 && (
                <section className="grid gap-1">
                  <h3 className="font-medium">{t('usersDeleted')}</h3>
                  <ul className="text-muted-foreground">
                    {deleted.map((user) => (
                      <li key={user.id} dir="ltr" className="text-start break-all">
                        {user.email}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {kept.length > 0 && (
                <section className="grid gap-1">
                  <h3 className="font-medium">{t('usersKept')}</h3>
                  <ul className="text-muted-foreground">
                    {kept.map((user) => (
                      <li key={user.id}>
                        <span dir="ltr" className="break-all">
                          {user.email}
                        </span>{' '}
                        — {t(`reasons.${user.reason}`)}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <p>{t('kept', { invoices: preview.kept.invoices, aiUsage: preview.kept.ai_usage })}</p>

              {preview.protected ? (
                <p role="alert" className="text-destructive">
                  {t('protected', { reason: preview.protected })}
                </p>
              ) : (
                <div className="grid gap-2">
                  <Label htmlFor={`confirm-${organizationId}`}>{t('confirmLabel', { name: confirmTarget(preview.name, preview.slug) })}</Label>
                  <Input
                    id={`confirm-${organizationId}`}
                    dir="auto"
                    autoComplete="off"
                    value={typed}
                    onChange={(e) => setTyped(e.target.value)}
                    disabled={isDeleting}
                  />
                  {typed !== '' && !matches && <p className="text-xs text-muted-foreground">{t('confirmMismatch')}</p>}
                </div>
              )}

              {failure && (
                <div role="alert" className="grid gap-2 text-destructive">
                  <p>{failure.message}</p>
                  {failure.channels.map((channel) =>
                    channel.outcome === 'not_possible' ? (
                      <Label key={channel.channelId} className="flex items-center gap-2">
                        <Checkbox
                          checked={acknowledged.includes(channel.channelId)}
                          onCheckedChange={(on) =>
                            setAcknowledged((ids) => (on === true ? [...ids, channel.channelId] : ids.filter((id) => id !== channel.channelId)))
                          }
                        />
                        {t('ackNoToken', { type: channel.type })}
                      </Label>
                    ) : (
                      <p key={channel.channelId}>
                        {channel.type}: {t(`outcomes.${channel.outcome}`)}
                      </p>
                    )
                  )}
                </div>
              )}

              {isDeleting && preview.channels.length > 0 && <p className="text-muted-foreground">{t('metaStep')}</p>}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={isDeleting}>
                  {tCommon('cancel')}
                </Button>
                <Button type="submit" variant="destructive" disabled={!canDelete}>
                  {isDeleting && <Loader2 className="animate-spin" />}
                  {t('deleteButton')}
                </Button>
              </DialogFooter>
            </form>
          )}

          {!preview && failure && (
            <p role="alert" className="text-destructive">
              {failure.message}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
