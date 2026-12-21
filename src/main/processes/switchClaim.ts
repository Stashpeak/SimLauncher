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
 * active profile in it read the wrong one: the running-apps scan surfaced the
 * outgoing profile's companions for a switch to an untracked profile (#840), and
 * #987's watcher could start a launch that made the commit refuse with
 * `launch-active`, leaving a half switch. The claim carries the incoming
 * profile's id, and the scan judges the game by that profile while it is held.
 *
 * The switch takes the claim right after its close phase, while its own launch
 * controller is still registered, so the two overlap and no gap opens when the
 * sequence ends. Its token rides on every reply from there on. The row gives it
 * back on any exit that does not reach the commit (`release-profile-switch`),
 * and `set-active-profile` ends it in main whatever it answers. Both name the
 * claim by its token, so neither can end a newer switch of the same game.
 *
 * A claim that ends WITHOUT a commit calls the abandoned handler, which the
 * running-apps module sets to a forced publish. The scan goes back to the
 * stored profile then, and the renderer may still be drawing the incoming one
 * from its own refresh, which no scan corrects: the change gate compares with
 * the last snapshot SENT, and that one never showed the incoming profile.
 *
 * Two backstops for a row that never does either. The owner's webContents
 * going away releases its claims at once. And a claim the row still holds
 * `PROFILE_SWITCH_CLAIM_BACKSTOP_MS` after the switch replied is released
 * anyway: a renderer that reloaded mid-switch keeps its webContents, so only a
 * clock catches it.
 *
 * A leaf beside `launchState.ts`, which mirrors the games held here into the
 * pushed state. It imports nothing else, so `running.ts` and `spawn.ts` can
 * both ask it without an import cycle, and the publish it needs arrives as a
 * handler for the same reason.
 */

/**
 * How long a claim may wait for the row after the switch replied. Between the
 * reply and the commit the row runs one running-apps refresh (a process read,
 * coalesced with the poll's) and one IPC, which take well under a second and
 * seconds at worst, so a minute only ever runs out on a row that is gone. A
 * leaked claim holds its game (judged by a profile that is not active, and
 * later no watcher start) for at most this long. Within the 30 to 120 s the #987 plan allows.
 */
export const PROFILE_SWITCH_CLAIM_BACKSTOP_MS = 60_000

/** The two members of a WebContents a claim uses, so tests can pass a fake. */
type ClaimOwner = Pick<WebContents, 'id' | 'once'>

interface ProfileSwitchClaim {
  token: string
  ownerId: number
  incomingProfileId: string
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
let onAbandoned: (() => void) | undefined

function syncSwitchingGames(): void {
  setSwitchingGames(claims.keys())
}

function dropClaim(gameKey: string, claim: ProfileSwitchClaim): void {
  if (claim.backstop !== undefined) clearTimeout(claim.backstop)
  claims.delete(gameKey)
}

/**
 * What to do when a claim ends without its commit: refused, cancelled, failed,
 * timed out, or its window gone. One handler, set by `running.ts` at load.
 */
export function setProfileSwitchAbandonedHandler(handler: () => void): void {
  onAbandoned = handler
}

/**
 * Hold `gameKey`'s profile switch to `incomingProfileId` for `owner` until it
 * commits. Returns the token the row gives back with `releaseProfileSwitch`
 * when it does not commit.
 *
 * The backstop does not start here: the switch's own sequence can run for
 * minutes (launch delays, consent prompts) and its controller holds the game
 * meanwhile. `armProfileSwitchBackstop` starts it when the switch replies.
 */
export function claimProfileSwitch(
  gameKey: string,
  owner: ClaimOwner,
  incomingProfileId: string
): string {
  // Replaced, not abandoned: the game is still mid-switch, under the new claim.
  const previous = claims.get(gameKey)
  if (previous) dropClaim(gameKey, previous)

  const token = `switch-${nextToken++}`
  claims.set(gameKey, { token, ownerId: owner.id, incomingProfileId, claimedAt: Date.now() })

  if (!watchedOwners.has(owner.id)) {
    watchedOwners.add(owner.id)
    const ownerId = owner.id
    owner.once('destroyed', () => {
      watchedOwners.delete(ownerId)
      const before = claims.size
      claims.forEach((claim, claimedGameKey) => {
        if (claim.ownerId === ownerId) dropClaim(claimedGameKey, claim)
      })
      syncSwitchingGames()
      if (claims.size < before) onAbandoned?.()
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
 * End the claim `token` names, if it is still `gameKey`'s. Only that one, on
 * every path: a commit or a release from an older switch of the same game,
 * whose row remounted while it ran, must not free the newer switch that
 * replaced it, or the newer switch's apps would run while nothing tells the
 * scan the store is about to change (#840).
 */
function endClaim(gameKey: string, token: string): boolean {
  const claim = claims.get(gameKey)
  if (!claim || claim.token !== token) return false
  dropClaim(gameKey, claim)
  syncSwitchingGames()
  return true
}

/**
 * End `gameKey`'s claim WITHOUT a commit, and tell the abandoned handler: the
 * row's release, a refused commit, or the backstop.
 */
export function releaseProfileSwitch(gameKey: string, token: string): void {
  if (endClaim(gameKey, token)) onAbandoned?.()
}

/**
 * End `gameKey`'s claim because the switch committed. Quiet: the commit
 * publishes the running apps itself, with the store already naming the
 * profile the claim did.
 */
export function commitProfileSwitch(gameKey: string, token: string): void {
  endClaim(gameKey, token)
}

/**
 * The profile each game with a held switch is being switched to, read in one
 * step so the scan can take it together with the store (#840). The tokens
 * stay in here: this is what the scan asks, not the right to release.
 */
export function getProfileSwitchTargets(): Map<string, string> {
  return new Map(Array.from(claims, ([gameKey, claim]) => [gameKey, claim.incomingProfileId]))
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
    incomingProfileId: claim.incomingProfileId,
    ageMs: now - claim.claimedAt,
    backstopArmed: claim.backstop !== undefined
  }))
}
