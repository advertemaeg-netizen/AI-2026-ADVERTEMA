import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { AiUsageOperation } from '@/lib/types/ai-usage'
import { errorForLog } from '@/lib/log'

/**
 * Logs what each AI call cost (ai_usage). The database fills in the
 * organization from the client and prices the call with the model's current
 * price, so a later price change doesn't rewrite history. Logging never
 * fails the call it describes.
 */

export type AiOperation = AiUsageOperation

/** Who a call is for; passed down to the AI calls */
export type AiUsageContext = {
  operation: AiOperation
  clientId: string
  conversationId?: string | null
}

export type TokenCounts = { promptTokens: number; completionTokens: number; totalTokens: number }

/**
 * Token estimate without a tokenizer: ~4 chars/token for Latin text, and
 * Arabic is denser (~2.5 chars/token), so count the two separately. Used
 * when the API doesn't report usage (embeddings).
 */
export function estimateTokens(text: string) {
  const arabic = text.match(/[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/g)?.length ?? 0
  return Math.ceil(arabic / 2.5 + (text.length - arabic) / 4)
}

/** A transcription: no tokens, the seconds the API billed. Never throws, like every usage write */
export function recordTranscriptionUsage(context: Omit<AiUsageContext, 'operation'> | undefined, model: string, seconds: number) {
  return recordAiUsage(context && { ...context, operation: 'transcription' }, model, { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, seconds)
}

// Models already reported as unpriced by this server instance
const warnedUnpriced = new Set<string>()

/**
 * Never throws: a failed log is written to the server log and the caller
 * carries on. A model without a row in model_pricing is logged with no cost;
 * that is said out loud (once per model), because a missing price otherwise
 * only shows as AI costs that look lower than they are.
 */
export async function recordAiUsage(context: AiUsageContext | undefined, model: string, tokens: TokenCounts, durationSeconds?: number) {
  if (!context) return
  try {
    const { data, error } = await createAdminClient()
      .from('ai_usage')
      .insert({
        client_id: context.clientId,
        conversation_id: context.conversationId ?? null,
        operation: context.operation,
        model,
        prompt_tokens: Math.max(0, Math.round(tokens.promptTokens)),
        completion_tokens: Math.max(0, Math.round(tokens.completionTokens)),
        total_tokens: Math.max(0, Math.round(tokens.totalTokens)),
        // Audio is billed by the minute: the seconds the API returned, which the database prices (prepare_ai_usage)
        ...(durationSeconds !== undefined ? { duration_seconds: Math.max(0, Math.round(durationSeconds * 100) / 100) } : {}),
      })
      .select('estimated_cost_usd')
      .single<{ estimated_cost_usd: number | null }>()
    if (error) throw error
    if (data.estimated_cost_usd === null && !warnedUnpriced.has(model)) {
      warnedUnpriced.add(model)
      console.warn(`[ai-usage] model "${model}" has no price in model_pricing: its calls are logged without a cost`)
    }
  } catch (error) {
    console.error(`[ai-usage] logging ${context.operation} for client ${context.clientId} failed`, errorForLog(error))
  }
}
