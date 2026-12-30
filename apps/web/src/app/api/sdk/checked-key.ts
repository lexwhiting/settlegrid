import { apiKeyHashCandidates } from '@/lib/crypto'
import { getRedis, tryRedis } from '@/lib/redis'

/**
 * Which keys /sdk/validate-key has found valid in the last day. Above the limit per address,
 * the meter routes read the body and look the key up only for these: an unknown key costs
 * one read in Redis.
 */
const ONE_DAY = 24 * 60 * 60
const entry = (key: string) => `sdk:checked-key:${apiKeyHashCandidates(key, 'live').at(-1)}`

export const rememberCheckedKey = (key: string) => tryRedis(() => getRedis().set(entry(key), 1, { ex: ONE_DAY }))

export const forgetCheckedKey = (key: string) => tryRedis(() => getRedis().del(entry(key)))

export async function isCheckedKey(key: string | null): Promise<boolean> {
  if (!key || key.length < 16) return false
  return (await tryRedis(() => getRedis().exists(entry(key)))) === 1
}
