import { useTranslations } from 'next-intl'
import { ExternalLink, MessagesSquare } from 'lucide-react'
import { Link } from '@/i18n/navigation'
import { Button } from '@/components/ui/button'
import { Badge, StateBadge } from '@/components/ui/badge'
import { RelativeTime } from '@/components/relative-time'
import { CommentMarker } from '@/components/comment-marker'
import { commentAnchor, type CommentItem, type CommentState } from '@/lib/types/comments'
import { ContactAvatar, useChannelName, useContactLabel } from '../../conversations/_components/conversation-bits'
import { CommentActions, ReplyActions } from './comment-actions'

const STATE_TONE = { visible: 'positive', hidden: 'warning', deleted: 'critical', gone: 'critical', unknown: 'quiet' } as const

/** How the comment or reply stands on its platform now */
function PlatformState({ state, facebook }: { state: CommentState | null; facebook: boolean }) {
  const t = useTranslations('comments')
  if (!state) return null
  return (
    <StateBadge state={state} variant={STATE_TONE[state]}>
      {state === 'gone' && facebook ? t('facebook.state.gone') : t(`state.${state}`)}
    </StateBadge>
  )
}

/**
 * One public comment as a thread (comments tab decisions, 3, and 2026-12-10):
 * who, the comment, its post, the account's replies under it, and how each
 * stands on its platform now. A manager replies, hides, deletes (and on
 * Facebook edits our reply) from here
 * (decision 4, no reply typed here, was reversed 2026-12-10); the private
 * conversation is one click away.
 */
export function CommentRow({ comment }: { comment: CommentItem }) {
  const t = useTranslations('comments')
  const contactLabel = useContactLabel()
  const channelName = useChannelName()
  const name = contactLabel({ contact_name: comment.contactName, contact_identifier: comment.contactIdentifier })

  return (
    <article
      id={comment.commentId ? commentAnchor(comment.commentId) : undefined}
      // Arriving from its private conversation: the row is the page's target, and says so
      className="flex scroll-mt-24 gap-3 px-4 py-3 target:bg-accent"
    >
      <ContactAvatar
        name={comment.contactName}
        channelType={comment.channel.type}
        surface="comment"
        // A Facebook comment is not Messenger's: its glyph is Facebook's, and the
        // owner's names have none for it, so it carries no tooltip
        channelLabel={comment.channel.type === 'facebook' ? undefined : channelName(comment.channel.type)}
      />

      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <p dir="auto" className="truncate font-medium">{name}</p>
            <CommentMarker />
          </div>
          <RelativeTime date={comment.createdAt} className="shrink-0 text-xs text-muted-foreground" />
        </div>
        <p className="flex min-w-0 gap-1 text-xs text-muted-foreground">
          <span dir="auto" className="min-w-0 truncate">{comment.client.name}</span>
          <span aria-hidden>·</span>
          <span dir="auto" className="min-w-0 truncate">{comment.channel.name}</span>
        </p>

        {/* The comment as written; it opens its post on the platform when the post can be linked */}
        <blockquote className="mt-2 border-s-2 border-foreground/30 ps-3 text-sm">
          {comment.postUrl ? (
            <a
              href={comment.postUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="group inline underline-offset-4 hover:underline focus-visible:underline"
            >
              <span dir="auto" className="whitespace-pre-line break-words">{comment.text}</span>
              <ExternalLink className="ms-1 inline size-3.5 align-[-0.125em] text-muted-foreground rtl:-scale-x-100" aria-hidden />
            </a>
          ) : (
            <span dir="auto" className="whitespace-pre-line break-words">{comment.text}</span>
          )}
        </blockquote>
        {comment.state && (
          <div className="mt-1.5">
            <PlatformState state={comment.state} facebook={comment.channel.type === 'facebook'} />
          </div>
        )}
        <CommentActions key={String(comment.can.reply)} comment={comment} />

        {comment.replies.length > 0 && (
          <ul className="mt-3 grid gap-3 ps-6">
            {comment.replies.map((reply) => (
              <li key={reply.id}>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{t('ourReply')}</span>
                  <RelativeTime date={reply.createdAt} />
                  <PlatformState state={reply.state} facebook={comment.channel.type === 'facebook'} />
                </div>
                <p className="mt-1 border-s-2 border-primary/40 ps-3 text-sm">
                  <span dir="auto" className="block whitespace-pre-line break-words">{reply.text}</span>
                </p>
                <ReplyActions key={String(reply.canEdit)} comment={comment} reply={reply} />
              </li>
            ))}
          </ul>
        )}

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {comment.privateReplySent && <Badge variant="positive">{t('privateSent')}</Badge>}
            {comment.replies.length === 0 && !comment.privateReplySent && <Badge variant="quiet">{t('noReply')}</Badge>}
          </div>
          {comment.dmConversationId && (
            <Button variant="outline" size="sm" asChild>
              <Link href={`/dashboard/conversations/${comment.dmConversationId}`}>
                <MessagesSquare aria-hidden />
                {t('openDm')}
              </Link>
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}
