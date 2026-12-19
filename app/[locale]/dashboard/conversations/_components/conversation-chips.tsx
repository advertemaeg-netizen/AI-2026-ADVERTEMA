import { useTranslations } from 'next-intl'
import { StateBadge, type BadgeVariant } from '@/components/ui/badge'
import {
  CONVERSATION_ALERT_THRESHOLDS,
  DEFAULT_NEEDS_HUMAN_REASON,
  type ConversationAlert,
  type ConversationListItem,
  type ConversationStage,
} from '@/lib/types/conversations'

/**
 * THE TWO CHIPS OF A CONVERSATION (the inbox row, the conversation header,
 * the lead panel): where the customer stands, and what needs attention. Both
 * are read from the database (conversation_stage, conversation_alert) and
 * only shown here: nothing in this file decides either.
 */

const STAGE_VARIANT: Record<ConversationStage, BadgeVariant> = {
  enquiry: 'info',
  numbers_sent: 'progress',
  details_captured: 'scheduled',
  booked: 'positive',
}

const ALERT_VARIANT: Record<ConversationAlert, BadgeVariant> = {
  needs_team: 'destructive',
  upset: 'critical',
  waiting: 'warning',
  no_reply: 'quiet',
}

export function StageChip({ stage }: { stage: ConversationStage }) {
  const t = useTranslations('conversations')
  return (
    <StateBadge state={stage} variant={STAGE_VARIANT[stage]}>
      {t(`stage.${stage}`)}
    </StateBadge>
  )
}

/**
 * The alert chip. needs_team keeps the label it always had: the reason the
 * conversation was marked for (needsHuman.badge.*), exactly as before.
 */
export function AlertChip({ conversation }: { conversation: Pick<ConversationListItem, 'alert' | 'needs_human_reason'> }) {
  const t = useTranslations('conversations')
  const { alert } = conversation
  if (!alert) return null
  if (alert === 'needs_team') {
    const reason = conversation.needs_human_reason ?? DEFAULT_NEEDS_HUMAN_REASON
    return (
      <StateBadge state={reason} variant="destructive">
        {t(`needsHuman.badge.${reason}`)}
      </StateBadge>
    )
  }
  // The hint is the chip's tooltip. The hours are the alert's own threshold ("at least this long"): the
  // row's relative time, beside it, says how long exactly
  return (
    <span title={t(`alert.hint.${alert}`, { hours: CONVERSATION_ALERT_THRESHOLDS.NO_REPLY_AFTER_HOURS })} className="inline-flex">
      <StateBadge state={alert} variant={ALERT_VARIANT[alert]}>
        {t(`alert.${alert}`)}
      </StateBadge>
    </span>
  )
}
