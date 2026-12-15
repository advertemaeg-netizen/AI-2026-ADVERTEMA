import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * THE NAMES ON AN INVOICE, LOOKED UP, NOT EMBEDDED (2026-12-15).
 *
 * Invoices are financial records and outlive the client or organization they
 * name, so invoices has no foreign key to either. PostgREST can only embed
 * (`client:clients(name)`) across a foreign key, so the names are read by id.
 * An id with no row left is simply absent from the map.
 */
const BATCH = 100

export async function namesById(supabase: SupabaseClient, table: 'clients' | 'organizations', ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))]
  const names = new Map<string, string>()
  for (let i = 0; i < wanted.length; i += BATCH) {
    const { data, error } = await supabase.from(table).select('id, name').in('id', wanted.slice(i, i + BATCH)).returns<{ id: string; name: string }[]>()
    if (error) throw new Error(`Failed to load ${table} names: ${error.code}`)
    for (const row of data ?? []) names.set(row.id, row.name)
  }
  return names
}
