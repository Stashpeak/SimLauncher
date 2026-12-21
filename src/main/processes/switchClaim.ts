import type { WebContents } from 'electron'

import { setSwitchingGames } from './launchState'

/**
 * A profile switch held in main until the row commits it (#987 criterion 3,
 * #840).
 *
 * `switch-profile-apps` closes the leaving apps and starts the incoming ones,
 * but the store keeps naming the profile being left until the row's
 * `set-active-profile` lands, one reply, a running-apps refresh and a second
 * IPC later. Main used to know nothing about that span, so anything reading the
 * active profile in it read the wrong one: external adoption surfaced the
 * outgoing profile's companions for a switch to an untracked profile (#840), and
 * #987's watcher could start a launch that made the commit refuse with
 * `launch-active`, leaving a half switch.
 *
 * The switch takes the claim right after its close phase, while its own launch
 * controller is still registered, so the two overlap and no gap opens when the
 * sequence ends. Its token rides on every reply from there on. The row gives it
 * back on any exit that does not reach the commit (`release-profile-switch`),
 * and `set-active-profile` releases it in main whatever it answers.
 *
 * Two backstops for a row that never does either. The owner's webContents
 * going away releases its claims at once. And a claim the row still holds
 * `PROFILE_SWITCH_CLAIM_BACKSTOP_MS` after the switch replied is released
 * anyway: a renderer that reloaded mid-switch keeps its webContents, so only a
 * clock catches it.
 *
 * A leaf beside `launchState.ts`, which mirrors the games held here into the
 * pushed state. It imports nothing else, so `running.ts` and `spawn.ts` can
 * both ask it without an import cycle.
 */

/**
 * How long a claim may wait for the row after the switch replied. Between the
 * reply and the commit the row runs one running-apps refresh (a process read,
 * coalesced with the poll's) and one IPC, which take well under a second and
 * seconds at worst, so a minute only ever runs out on a row that is gone. A
 * leaked claim holds its game (no adoption, and later no watcher start) for at
 * most this long. Within the 30 to 120 s the #987 plan allows.
 */
export const PROFILE_SWITCH_CLAIM_BACKSTOP_MS = 60_000

/** The two members of a WebContents a claim uses, so tests can pass a fake. */
type ClaimOwner = Pick<WebContents, 'id' | 'once'>

interface ProfileSwitchClaim {
  token: string
  ownerId: number
  claimedAt: number
  backstop?: ReturnType<typeof setTimeout>
}

// One claim per game. A second switch of the same game before the first one
// committed is turned away by the row (`switchInFlightRef`) and by main's
// launch gate while the first one runs, so a replacement only happens after a
// row lost its claim; the newer claim then wins and the older token frees
// nothing.
const claims = new Map<string, ProfileSwitchClaim>()
// Owners whose `destroyed` is already watched. One listener per window for its
// whole life, not one per switch, so a player switching all evening does not
// pile listeners onto it.
const watchedOwners = new Set<number>()
let nextToken = 1

function syncSwitchingGames(): void {
  setSwitchingGames(claims.keys())
}

function dropClaim(gameKey: string, claim: ProfileSwitchClaim): void {
  if (claim.backstop !== undefined) clearTimeout(claim.backstop)
  claims.delete(gameKey)
}

/**
 * Hold `gameKey`'s profile switch for `owner` until it commits. Returns the
 * token the row gives back with `releaseProfileSwitch` when it does not commit.
 *
 * The backstop does not start here: the switch's own sequence can run for
 * minutes (launch delays, consent prompts) and its controller holds the game
 * meanwhile. `armProfileSwitchBackstop` starts it when the switch replies.
 */
export function claimProfileSwitch(gameKey: string, owner: ClaimOwner): string {
  const previous = claims.get(gameKey)
  if (previous) dropClaim(gameKey, previous)

  const token = `switch-${nextToken++}`
  claims.set(gameKey, { token, ownerId: owner.id, claimedAt: Date.now() })

  if (!watchedOwners.has(owner.id)) {
    watchedOwners.add(owner.id)
    const ownerId = owner.id
    owner.once('destroyed', () => {
      watchedOwners.delete(ownerId)
      claims.forEach((claim, claimedGameKey) => {
        if (claim.ownerId === ownerId) dropClaim(claimedGameKey, claim)
      })
      syncSwitchingGames()
    })
  }

  syncSwitchingGames()
  return token
}

/**
 * The switch has replied, so the claim now waits on the row alone: start its
 * clock. Does nothing when the claim is gone already, or was replaced.
 */
export function armProfileSwitchBackstop(gameKey: string, token: string): void {
  const claim = claims.get(gameKey)
  if (!claim || claim.token !== token) return
  if (claim.backstop !== undefined) clearTimeout(claim.backstop)
  claim.backstop = setTimeout(
    () => releaseProfileSwitch(gameKey, token),
    PROFILE_SWITCH_CLAIM_BACKSTOP_MS
  )
  // Nothing else waits on this timer, so it must not keep a process alive.
  claim.backstop.unref?.()
}

/**
 * Give back `gameKey`'s claim. With a token, only the claim that token names:
 * a late release from an older switch must not free the one that replaced it.
 * Without one, any claim for the game: that is the commit, after which the
 * store is the truth for the game whoever claimed it.
 */
export function releaseProfileSwitch(gameKey: string, token?: string): void {
  const claim = claims.get(gameKey)
  if (!claim || (token !== undefined && claim.token !== token)) return
  dropClaim(gameKey, claim)
  syncSwitchingGames()
}

/**
 * Whether `gameKey`'s profile switch is held, or with no game, whether any is:
 * the second form is what the launch lock's busy check asks.
 */
export function isProfileSwitchInFlight(gameKey?: string): boolean {
  return gameKey === undefined ? claims.size > 0 : claims.has(gameKey)
}

/**
 * The claims as plain data for the debug snapshot (#867). The token stays out:
 * it is the right to release, and the snapshot is something a user may paste
 * into an issue.
 */
export function describeProfileSwitchClaims(now = Date.now()) {
  return Array.from(claims, ([gameKey, claim]) => ({
    gameKey,
    ownerId: claim.ownerId,
    ageMs: now - claim.claimedAt,
    backstopArmed: claim.backstop !== undefined
  }))
}
