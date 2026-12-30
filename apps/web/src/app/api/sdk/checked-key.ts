import { randomUUID } from 'node:crypto'
import { apiKeyHashCandidates } from '@/lib/crypto'
import { waitASecond } from '@/lib/after-reply'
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
 * Redis keeps the places of one minute as a set of ids, and drops the set a minute after its first
 * place. The Redis client sends a command again if it gets no answer, so a command can run twice:
 * with an id for each request, that never makes extra room. Nor does a request that started in an
 * earlier minute make any in a later one.
 */
const ONE_DAY = 24 * 60 * 60
const PLACES_PER_MINUTE = 1000

const hash = (key: string) => apiKeyHashCandidates(key, 'live').at(-1)
const checked = (key: string) => `sdk:checked-key:${hash(key)}`

const places = (holder: string) => `sdk:checked-key-places:${holder}`

/**
 * Takes a place for the request ARGV[1], unless ARGV[2] are taken. Returns whether it has one. Redis runs a script as one
 * step, so a request that finds no place left takes none, and there is no set without an end.
 */
const TAKE_PLACE =
  "if redis.call('sismember', KEYS[1], ARGV[1]) == 1 then return 1 end if redis.call('scard', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end redis.call('sadd', KEYS[1], ARGV[1]) if redis.call('scard', KEYS[1]) == 1 then redis.call('expire', KEYS[1], 60) end return 1"

export const rememberCheckedKey = (key: string, buyer: string) =>
  waitASecond('sdk.remember_checked_key', tryRedis(() => getRedis().set(checked(key), buyer, { ex: ONE_DAY })), null)

export const forgetCheckedKey = (key: string) =>
  waitASecond('sdk.forget_checked_key', tryRedis(() => getRedis().del(checked(key))), null)

interface Place { holder: string; id: string }

/**
 * Takes one of the buyer's places at this address for the request, or returns null if the key wasn't checked, none is left, or
 * Redis takes over a second: a charge that starts late can come after the caller gave up and sent it again.
 * If Redis takes the place after all, it stays taken until the minute ends.
 */
export async function admitCheckedKey(key: string | null, ip: string): Promise<Place | null> {
  if (!key || key.length < 16) return null
  const admission = tryRedis(async () => {
    const buyer = await getRedis().get<string>(checked(key))
    if (!buyer) return null
    const place = { holder: `${buyer}:${ip}`, id: randomUUID() }
    const isTaken = await getRedis().eval<[string, number], number>(TAKE_PLACE, [places(place.holder)], [place.id, PLACES_PER_MINUTE])
    return isTaken ? place : null
  })
  return waitASecond('sdk.take_place', admission, null)
}

/** Gives the place back, for a request that made a new charge. Don't wait for it before the reply. */
export const givePlaceBack = ({ holder, id }: Place) => tryRedis(() => getRedis().srem(places(holder), id))
