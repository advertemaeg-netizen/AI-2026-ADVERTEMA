import { getTranslations } from 'next-intl/server'
import { badgeVariants } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { Link } from '@/i18n/navigation'
import {
  CONVERSATION_ALERTS,
  CONVERSATION_STAGES,
  type ConversationStatusCounts,
  type ConversationView,
} from '@/lib/types/conversations'

/**
 * THE CHIP ROW ABOVE THE INBOX: All, the four alerts, the four stages, each
 * with how many conversations are in it. One selection, kept in the URL
 * (?view=alert.waiting) beside the filter bar's own parameters, which it
 * leaves as they are. The selection is applied by the database to every
 * conversation, not to the rows this page loaded, and so are the counts
 * (conversation_status_counts); they describe the whole inbox, whatever else
 * the bar narrows.
 */
export async function StatusFilter({
  view,
  counts,
  params,
}: {
  view: ConversationView | undefined
  /** Null when the counts could not be read: the chips still filter, without numbers */
  counts: ConversationStatusCounts | null
  /** The page's other search parameters, kept on every chip's link */
  params: Record<string, string>
}) {
  const t = await getTranslations('conversations')
  const format = (n: number | undefined) => (n === undefined ? null : <span className="tabular-nums opacity-70">{n}</span>)
  const href = (value: string | null) => {
    const query = { ...params }
    delete query.view
    if (value) query.view = value
    return { pathname: '/dashboard/conversations' as const, query }
  }
  const chip = (key: string, value: string | null, label: string, count: number | undefined, selected: boolean) => (
    <li key={key}>
      {/* The link wears the badge's classes itself. Not <Badge asChild>: Badge hands its slot two children (its glyph's
          place and the link), and Radix's Slot throws on anything but one element: that took the inbox down on 19 December 2026 */}
      <Link href={href(value)} aria-current={selected ? 'true' : undefined} data-slot="badge" className={cn(badgeVariants({ variant: selected ? 'default' : 'outline' }), 'h-7 px-3')}>
        {label}
        {format(count)}
      </Link>
    </li>
  )

  return (
    <nav aria-label={t('filter.label')} className="mt-4">
      <ul className="flex flex-wrap items-center gap-1.5">
        {chip('all', null, t('filter.all'), counts?.all, !view)}
        {CONVERSATION_ALERTS.map((key) =>
          chip(`alert.${key}`, `alert.${key}`, t(`alert.${key}`), counts?.alert[key], view?.kind === 'alert' && view.key === key)
        )}
        {CONVERSATION_STAGES.map((key) =>
          chip(`stage.${key}`, `stage.${key}`, t(`stage.${key}`), counts?.stage[key], view?.kind === 'stage' && view.key === key)
        )}
      </ul>
    </nav>
  )
}
