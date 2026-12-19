import { createHash, timingSafeEqual } from 'node:crypto'
import type { NextRequest } from 'next/server'
import { runFollowUps } from '@/lib/follow-up'
import { createAdminClient } from '@/lib/supabase/admin'
import { errorForLog } from '@/lib/log'

/**
 * THE FOLLOW-UP JOB'S DOOR (src/lib/follow-up.ts). The server's cron calls it
 * every five minutes (deploy/follow-up-cron.sh):
 *
 *   POST /api/jobs/follow-ups        Authorization: Bearer <FOLLOW_UP_JOB_SECRET>
 *
 * Nobody is signed in here, so the secret is the whole check. WITHOUT
 * FOLLOW_UP_JOB_SECRET IN THE ENVIRONMENT THE ROUTE REFUSES EVERYONE (503): an
 * unset variable must never mean an open door. A wrong or missing secret is
 * 401. It answers COUNTS ONLY: how many were looked at, sent, declined,
 * stopped and why. Never a customer, a conversation or a word of a message.
 *
 * One run at a time in this process: a call that arrives while one is running
 * is told so and does nothing. Two processes at once are safe all the same:
 * the claim row is what stops a second send, not this flag.
 */

let running = false

const digest = (value: string) => createHash('sha256').update(value).digest()

export async function POST(request: NextRequest) {
  const secret = process.env.FOLLOW_UP_JOB_SECRET
  if (!secret) {
    console.error('[follow-up] FOLLOW_UP_JOB_SECRET is not set: the job is refused')
    return Response.json({ error: 'not_configured' }, { status: 503 })
  }
  const header = request.headers.get('authorization') ?? ''
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
  // Compared as digests: equal lengths, constant time
  if (!given || !timingSafeEqual(digest(given), digest(secret))) return Response.json({ error: 'unauthorized' }, { status: 401 })

  if (running) return Response.json({ busy: true })
  running = true
  try {
    return Response.json(await runFollowUps({ supabase: createAdminClient() }))
  } catch (error) {
    console.error('[follow-up] the run failed', errorForLog(error))
    return Response.json({ error: 'failed' }, { status: 500 })
  } finally {
    running = false
  }
}
