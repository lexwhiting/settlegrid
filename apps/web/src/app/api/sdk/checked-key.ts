import { randomUUID } from 'node:crypto'
import { apiKeyHashCandidates } from '@/lib/crypto'
import { getRedis, tryRedis } from '@/lib/redis'

/**
 * Who may still use the meter routes above the limit per address: keys that /sdk/validate-key
 * has found valid in the last day. For any other request the routes neither read the body nor
 * ask the database.
 *
 * From one address, the buyer of such a key has room for as many requests a minute as the address
 * itself, over all their keys. Every request takes a place before its body is read, and only a new
 * charge gives it back, so what doesn't pay is limited. The room is per address, so that a buyer
 * can't use it up from elsewhere to stay uncharged at a busy tool.
 * The minute starts with the first place taken in it and has an id. A place can only be given back
 * to its own minute, so a charge that ends later makes no extra room. Redis runs a script as one
 * step: a refused request never takes a place, and a minute can't end halfway.
 */
const ONE_DAY = 24 * 60 * 60
const PLACES_PER_MINUTE = 1000

const hash = (key: string) => apiKeyHashCandidates(key, 'live').at(-1)
const checked = (key: string) => `sdk:checked-key:${hash(key)}`

const places = (holder: string) => `sdk:checked-key-places:${holder}`

/** Opens a minute with the id ARGV[1] if none is open. Returns the id of the open one, or nothing if its ARGV[2] places are taken. */
const TAKE_PLACE =
  "local window = redis.call('hget', KEYS[1], 'window') if not window then window = ARGV[1] redis.call('hset', KEYS[1], 'window', window, 'taken', 0) redis.call('expire', KEYS[1], 60) end if tonumber(redis.call('hget', KEYS[1], 'taken')) >= tonumber(ARGV[2]) then return false end redis.call('hincrby', KEYS[1], 'taken', 1) return window"

/** Gives a place back if the minute ARGV[1] is still open. */
const GIVE_PLACE_BACK =
  "if redis.call('hget', KEYS[1], 'window') == ARGV[1] then redis.call('hincrby', KEYS[1], 'taken', -1) end return 1"

export const rememberCheckedKey = (key: string, buyer: string) => tryRedis(() => getRedis().set(checked(key), buyer, { ex: ONE_DAY }))

export const forgetCheckedKey = (key: string) => tryRedis(() => getRedis().del(checked(key)))

interface Place { holder: string; minute: string }

/**
 * Takes one of the buyer's places at this address for the request, or returns null if the key wasn't checked, none is left, or
 * Redis takes over a second: a charge that starts late can come after the caller gave up and sent it again.
 */
export async function admitCheckedKey(key: string | null, ip: string): Promise<Place | null> {
  if (!key || key.length < 16) return null
  const admission = tryRedis(async () => {
    const buyer = await getRedis().get<string>(checked(key))
    if (!buyer) return null
    const holder = `${buyer}:${ip}`
    const minute = await getRedis().eval<[string, number], string | null>(TAKE_PLACE, [places(holder)], [randomUUID(), PLACES_PER_MINUTE])
    return minute ? { holder, minute } : null
  })
  return Promise.race([admission, new Promise<null>((done) => setTimeout(done, 1000, null))])
}

/** Gives the place back to the minute it was taken in, for a request that made a new charge. Don't wait for it before the reply. */
export const givePlaceBack = ({ holder, minute }: Place) => tryRedis(() => getRedis().eval(GIVE_PLACE_BACK, [places(holder)], [minute]))
