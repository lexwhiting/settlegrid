import { after } from 'next/server'
import { logger } from '@/lib/logger'

/**
 * Lets work that the reply doesn't depend on, such as an email, finish after the
 * reply is sent. On Vercel a function can be paused as soon as it has replied;
 * after() keeps it running until the work settles. A failure is logged as `what`.
 */
export function finishAfterReply(what: string, work: Promise<unknown>): void {
  const settled = work.catch((err) => logger.error('after_reply.failed', { what }, err))
  try {
    after(() => settled)
  } catch {
    /* not in a request scope (tests, scripts): the work still runs */
  }
}

/** Waits at most a second for work that must not hold up the reply. If that fails or takes longer, it gives `otherwise`; the work goes on. */
export function waitASecond<T>(what: string, work: Promise<T>, otherwise: T): Promise<T> {
  finishAfterReply(what, work)
  return Promise.race([work.catch(() => otherwise), new Promise<T>((done) => setTimeout(done, 1000, otherwise))])
}
