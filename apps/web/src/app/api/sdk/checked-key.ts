import { apiKeyHashCandidates } from '@/lib/crypto'
import { getRedis, tryRedis } from '@/lib/redis'

/**
 * Who may still use the meter routes above the limit per address: keys that /sdk/validate-key
 * has found valid in the last day. For any other request the routes neither read the body nor
 * ask the database.
 *
 * Such a key has room for as many requests a minute as an address. Every request takes a place
 * before its body is read, and only a new charge gives it back, so what doesn't pay is limited.
 */
const ONE_DAY = 24 * 60 * 60
const PLACES_PER_MINUTE = 1000

const hash = (key: string) => apiKeyHashCandidates(key, 'live').at(-1)
const checked = (key: string) => `sdk:checked-key:${hash(key)}`

async function takePlaces(key: string, places: 1 | -1): Promise<number> {
  const pipeline = getRedis().pipeline()
  pipeline.incrby(`sdk:checked-key-places:${hash(key)}`, places)
  pipeline.expire(`sdk:checked-key-places:${hash(key)}`, 60, 'NX')
  const [taken] = await pipeline.exec<[number, number]>()
  return taken
}

export const rememberCheckedKey = (key: string) => tryRedis(() => getRedis().set(checked(key), 1, { ex: ONE_DAY }))

export const forgetCheckedKey = (key: string) => tryRedis(() => getRedis().del(checked(key)))

/** Takes a place for this request. False if the key wasn't checked or has no place left. */
export async function admitCheckedKey(key: string | null): Promise<boolean> {
  if (!key || key.length < 16) return false
  const isAdmitted = await tryRedis(async () => {
    if ((await getRedis().exists(checked(key))) !== 1) return false
    if ((await takePlaces(key, 1)) <= PLACES_PER_MINUTE) return true
    await takePlaces(key, -1) // a refused request must not keep later charges out
    return false
  })
  return isAdmitted ?? false
}

/** Gives the place back, for a request that made a new charge. */
export const givePlaceBack = (key: string) => tryRedis(() => takePlaces(key, -1))
