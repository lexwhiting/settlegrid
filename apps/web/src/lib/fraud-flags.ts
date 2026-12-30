import { inArray } from 'drizzle-orm'
import { db } from './db'
import { invocations } from './db/schema'
import { logger } from './logger'
import { getRedis, tryRedis } from './redis'

/**
 * Flags calls for review after they were charged. A call waits in a Redis set until its flag is stored. So if
 * storing it fails, a repeat of the call or the anomaly detection job stores it later. Nothing here moves money.
 */
const WAITING = 'fraud:flags-to-store'
const PER_RUN = 1000

async function store(ids: string[], added: Promise<unknown> = Promise.resolve()): Promise<boolean> {
  try {
    await db.update(invocations).set({ isFlagged: true }).where(inArray(invocations.id, ids))
  } catch (err) {
    logger.error('fraud.flag_not_stored', { invocationIds: ids.slice(0, 20), count: ids.length }, err)
    return false
  }
  await added // or it could come after the removal
  await tryRedis(() => getRedis().srem(WAITING, ...ids))
  return true
}

export async function flagCharge(invocationId: string): Promise<void> {
  // At the same time: a Redis that gives no answer must not keep the flag from the database.
  await store([invocationId], tryRedis(() => getRedis().sadd(WAITING, invocationId)))
}

/** For a repeat of a charge: whether its flag was still waiting. If so, this stores it. */
export async function storeFlagIfWaiting(invocationId: string): Promise<boolean> {
  const isWaiting = (await tryRedis(() => getRedis().sismember(WAITING, invocationId))) === 1
  if (isWaiting) await store([invocationId])
  return isWaiting
}

/** For the scheduled job. Gives the number of flags it stored. */
export async function storeWaitingFlags(): Promise<number> {
  const ids = (await tryRedis(() => getRedis().srandmember<string[]>(WAITING, PER_RUN))) ?? []
  return ids.length > 0 && (await store(ids)) ? ids.length : 0
}
