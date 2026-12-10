'use client'

import { useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { toast } from 'sonner'
import { Eye, EyeOff, Pencil, Reply, SendHorizontal, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { deleteComment, editReply, replyToComment, setCommentHidden } from '@/lib/actions/comments'
import { replyTooLong, type CommentActionError, type CommentItem, type CommentReply } from '@/lib/types/comments'
import type { ChannelType } from '@/lib/types/channels'

/*
 * What a manager can do to an Instagram or Facebook comment, and to our replies
 * under it. Only what the server said is possible is drawn (comment.can,
 * reply.canDelete, reply.canEdit), and the server checks again on every click.
 * Editing is Facebook's alone, and only our own reply.
 */

/** The error's words: those that name the platform have Facebook's own */
function useActionError(platform: ChannelType) {
  const t = useTranslations('comments')
  return (error: CommentActionError) =>
    platform === 'facebook' && (error === 'refused' || error === 'unconfirmed' || error === 'noEffect') ? t(`facebook.errors.${error}`) : t(`errors.${error}`)
}

/** Reply, hide or unhide, delete: the visitor's comment */
export function CommentActions({ comment }: { comment: CommentItem }) {
  const t = useTranslations('comments')
  const [replying, setReplying] = useState(false)
  // Closing the form puts focus back on the button that opened it
  const [returnFocus, setReturnFocus] = useState(false)
  const [isUpdating, startUpdating] = useTransition()
  const errorText = useActionError(comment.channel.type)
  const { can, state } = comment
  const facebook = comment.channel.type === 'facebook'
  if (!can.reply && !can.hide && !can.delete) return null
  const hidden = state === 'hidden'

  function toggleHidden() {
    startUpdating(async () => {
      const result = await setCommentHidden(comment.client.id, comment.id, !hidden)
      if (result.ok) toast.success(hidden ? t('toast.unhidden') : t('toast.hidden'))
      else toast.error(errorText(result.error))
    })
  }

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-2">
        {can.reply && !replying && (
          <Button variant="outline" size="sm" onClick={() => setReplying(true)} disabled={isUpdating} autoFocus={returnFocus} onBlur={() => setReturnFocus(false)}>
            <Reply data-icon="inline-start" className="rtl:-scale-x-100" />
            {t('actions.reply')}
          </Button>
        )}
        {can.hide && (
          <Button variant="outline" size="sm" onClick={toggleHidden} disabled={isUpdating || replying}>
            {hidden ? <Eye data-icon="inline-start" /> : <EyeOff data-icon="inline-start" />}
            {hidden ? t('actions.unhide') : t('actions.hide')}
          </Button>
        )}
        {can.delete && (
          <DeleteButton
            platform={comment.channel.type}
            clientId={comment.client.id}
            rowId={comment.id}
            title={facebook ? t('facebook.delete.commentTitle') : t('delete.commentTitle')}
            disabled={isUpdating}
          />
        )}
      </div>
      {can.reply && replying && (
        <ReplyForm
          comment={comment}
          onClose={() => {
            setReplying(false)
            setReturnFocus(true)
          }}
        />
      )}
    </div>
  )
}

function ReplyForm({ comment, onClose }: { comment: CommentItem; onClose: () => void }) {
  const t = useTranslations('comments')
  const tCommon = useTranslations('common')
  const [draft, setDraft] = useState('')
  const [isSending, startSending] = useTransition()
  const errorText = useActionError(comment.channel.type)
  const tooLong = replyTooLong(comment.channel.type, draft)
  const hintId = `reply-hint-${comment.id}`

  function send() {
    startSending(async () => {
      const result = await replyToComment(comment.client.id, comment.id, draft)
      if (result.ok) toast.success(t('toast.replied'))
      else toast.error(errorText(result.error))
      // Posted, or possibly posted: the draft is not left to be posted twice
      if (result.ok || result.error === 'postedNotSaved' || result.error === 'unconfirmed') onClose()
    })
  }

  // The button alone sends: a public reply does not go on a stray Enter
  return (
    <form
      className="mt-2 grid gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        send()
      }}
    >
      <Textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={t('reply.placeholder')}
        aria-label={t('reply.placeholder')}
        aria-invalid={tooLong || undefined}
        aria-describedby={hintId}
        dir="auto"
        rows={2}
        autoFocus
        className="max-h-40 resize-none"
      />
      <p id={hintId} className={tooLong ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
        {tooLong ? (comment.channel.type === 'facebook' ? t('facebook.reply.tooLong') : t('reply.tooLong')) : t('reply.publicNote')}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={isSending}>
          {tCommon('cancel')}
        </Button>
        <Button type="submit" variant="action" size="sm" disabled={!draft.trim() || tooLong || isSending}>
          <SendHorizontal data-icon="inline-start" className="rtl:rotate-180" />
          {isSending ? t('reply.sending') : t('reply.send')}
        </Button>
      </div>
    </form>
  )
}

/** Edit (Facebook) and delete: our own reply. Never hide */
export function ReplyActions({ comment, reply }: { comment: CommentItem; reply: CommentReply }) {
  const t = useTranslations('comments')
  const [editing, setEditing] = useState(false)
  const [returnFocus, setReturnFocus] = useState(false)
  if (!reply.canEdit && !reply.canDelete) return null

  return (
    <div className="mt-1">
      <div className="flex flex-wrap items-center gap-2">
        {reply.canEdit && !editing && (
          <Button variant="outline" size="sm" onClick={() => setEditing(true)} autoFocus={returnFocus} onBlur={() => setReturnFocus(false)}>
            <Pencil data-icon="inline-start" />
            {t('actions.edit')}
          </Button>
        )}
        {reply.canDelete && (
          <DeleteButton
            platform={comment.channel.type}
            clientId={comment.client.id}
            rowId={reply.id}
            title={comment.channel.type === 'facebook' ? t('facebook.delete.replyTitle') : t('delete.replyTitle')}
            disabled={editing}
          />
        )}
      </div>
      {reply.canEdit && editing && (
        <EditForm
          key={reply.text}
          comment={comment}
          reply={reply}
          onClose={() => {
            setEditing(false)
            setReturnFocus(true)
          }}
        />
      )}
    </div>
  )
}

function EditForm({ comment, reply, onClose }: { comment: CommentItem; reply: CommentReply; onClose: () => void }) {
  const t = useTranslations('comments')
  const tCommon = useTranslations('common')
  const [draft, setDraft] = useState(reply.text)
  const [isSaving, startSaving] = useTransition()
  const errorText = useActionError(comment.channel.type)
  const tooLong = replyTooLong(comment.channel.type, draft)
  const hintId = `edit-hint-${reply.id}`

  function save() {
    startSaving(async () => {
      const result = await editReply(comment.client.id, reply.id, draft)
      if (result.ok) toast.success(t('toast.edited'))
      else toast.error(errorText(result.error))
      if (result.ok || result.error === 'editedNotSaved') onClose()
    })
  }

  return (
    <form
      className="mt-2 grid gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
    >
      <Textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        aria-label={t('edit.label')}
        aria-invalid={tooLong || undefined}
        aria-describedby={hintId}
        dir="auto"
        rows={2}
        autoFocus
        className="max-h-40 resize-none"
      />
      <p id={hintId} className={tooLong ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
        {tooLong ? t('facebook.reply.tooLong') : t('reply.publicNote')}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={isSaving}>
          {tCommon('cancel')}
        </Button>
        <Button type="submit" size="sm" disabled={!draft.trim() || draft.trim() === reply.text.trim() || tooLong || isSaving}>
          {isSaving ? t('edit.saving') : t('edit.save')}
        </Button>
      </div>
    </form>
  )
}

/** Delete, confirmed first: neither platform has a way back */
function DeleteButton({ platform, clientId, rowId, title, disabled }: { platform: ChannelType; clientId: string; rowId: string; title: string; disabled?: boolean }) {
  const t = useTranslations('comments')
  const errorText = useActionError(platform)
  const tCommon = useTranslations('common')
  const [open, setOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()

  function handleDelete(e: React.MouseEvent) {
    // Keep the dialog open until the server responds
    e.preventDefault()
    startDelete(async () => {
      const result = await deleteComment(clientId, rowId)
      if (result.ok) {
        toast.success(platform === 'facebook' ? t('facebook.toast.deleted') : t('toast.deleted'))
        setOpen(false)
      } else {
        toast.error(errorText(result.error))
      }
    })
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => !isDeleting && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="sm" className="ms-auto text-destructive hover:text-destructive" disabled={disabled}>
          <Trash2 data-icon="inline-start" />
          {t('actions.delete')}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{t('delete.description')}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isDeleting}>{tCommon('cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={handleDelete} disabled={isDeleting}>
            {isDeleting ? tCommon('loading') : t('actions.delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
