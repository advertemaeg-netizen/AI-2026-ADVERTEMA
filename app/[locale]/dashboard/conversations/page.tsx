import { getTranslations } from 'next-intl/server'
import { MessagesSquare } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { getConversations, getConversationStatusCounts } from '@/lib/actions/conversations'
import { getClients } from '@/lib/actions/clients'
import { parseListFilters } from '@/lib/list-filters'
import { getSelectedClient } from '@/lib/auth/client-context'
import { CONVERSATION_STATUSES, parseConversationView, type ConversationFilters } from '@/lib/types/conversations'
import { ListFiltersBar } from '@/components/list-filters-bar'
import { InboxRealtime } from './_components/inbox-realtime'
import { ConversationRow } from './_components/conversation-row'
import { StatusFilter } from './_components/status-filter'

export default async function ConversationsPage({
  searchParams,
}: PageProps<'/[locale]/dashboard/conversations'>) {
  const params = await searchParams
  const filters: ConversationFilters = parseListFilters(params, CONVERSATION_STATUSES)
  // The chip row's selection, beside the bar's own filters
  filters.view = parseConversationView(params.view)
  // Scoped to the client picked in the sidebar switcher, if any
  const selectedClient = await getSelectedClient()
  if (selectedClient) filters.clientId = selectedClient.id
  const t = await getTranslations('conversations')
  const [conversations, clients, counts] = await Promise.all([getConversations(filters), getClients(), getConversationStatusCounts(filters.clientId)])
  // What the chips' links keep: the bar's parameters, as the URL has them
  const kept = Object.fromEntries(Object.entries(params).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))

  const hasFilters = Object.entries(filters).some(([key, value]) => value && !(key === 'clientId' && selectedClient))

  return (
    <div className="page animate-enter">
      <InboxRealtime />

      <div className="mb-6">
        <h1 className="page-title">{t('title')}</h1>
        <p className="text-muted-foreground mt-1">{t('description')}</p>
      </div>

      <ListFiltersBar
        namespace="conversations"
        statuses={CONVERSATION_STATUSES}
        filters={filters}
        clients={clients.map((client) => ({ id: client.id, name: client.name }))}
        clientLocked={!!selectedClient}
      />

      <StatusFilter view={filters.view} counts={counts} params={kept} />

      <Card className="mt-4 py-0">
        <CardContent className="px-0">
          {conversations.length === 0 ? (
            <div className="empty-field flex flex-col items-center gap-2 rounded-[inherit] py-16 text-center text-sm text-muted-foreground">
              <MessagesSquare className="size-8" />
              {hasFilters ? t('emptyFiltered') : t('empty')}
            </div>
          ) : (
            <ul className="divide-y">
              {conversations.map((conversation) => (
                <li key={conversation.id}>
                  <ConversationRow conversation={conversation} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {conversations.length >= 100 && (
        <p className="mt-3 text-center text-xs text-muted-foreground">{t('limitNotice')}</p>
      )}
    </div>
  )
}
