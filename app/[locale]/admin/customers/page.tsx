import { getTranslations } from 'next-intl/server'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { requireSuperAdmin } from '@/lib/auth/guards'
import { getOrganizations } from '@/lib/actions/admin'
import { getProtectedOrganizations } from '@/lib/actions/admin-delete-client'
import { parseOrgListParams } from '@/lib/admin-list'
import { CustomersTable } from '../_components/customers-table'

export default async function AdminCustomersPage({ params, searchParams }: PageProps<'/[locale]/admin/customers'>) {
  const { locale } = await params
  await requireSuperAdmin(locale)

  const t = await getTranslations('admin.customers')
  const list = parseOrgListParams(await searchParams)
  const [all, protectedReasons] = await Promise.all([getOrganizations(list.q, list.sort), getProtectedOrganizations()])
  const organizations = all.filter(
    (org) =>
      (!list.status || org.isActive === (list.status === 'active')) && (!list.type || org.orgType === list.type)
  )

  return (
    <div className="page animate-enter">
      <div className="mb-8">
        <h1 className="page-title">{t('title')}</h1>
        <p className="text-muted-foreground mt-1">{t('description')}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t('all')}</CardTitle>
          <CardDescription>{t('count', { count: organizations.length })}</CardDescription>
        </CardHeader>
        <CardContent>
          <CustomersTable organizations={organizations} params={list} showFilters protectedReasons={protectedReasons} />
        </CardContent>
      </Card>
    </div>
  )
}
