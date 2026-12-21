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
 * claim by its token, so neither can end a newer switch of the same game, and
 * a commit that is not the game's current switch writes nothing
 * (`getProfileSwitchCommitRefusal`).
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

// One claim per game, and while it is held nothing else moves that game: main
// refuses a second switch, a Launch, Relaunch missing apps
// (`getProfileSwitchLaunchRefusal`) and a save that changes its active profile
// (Astra on #1176). The scan only VIEWS the game by the incoming profile; it
// writes no bookkeeping by it.
const claims = new Map<string, ProfileSwitchClaim>()
// Owners whose `destroyed` is already watched. One listener per window for its
// whole life, not one per switch, so a player switching all evening does not
// pile listeners onto it.
const watchedOwners = new Set<number>()
// Switches between their launch registration and their claim, by game: the
// plan, the process reads and the close phase, which can take seconds (#1178).
// A mark per switch, so a late end cannot clear a newer switch's.
const runningSwitches = new Map<string, symbol>()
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
  // Not reachable through IPC: `switch-profile-apps` refuses a game whose claim
  // is held before it gets here. Kept so a direct caller cannot leave the old
  // claim's backstop timer running; the claim tests use it to stand in for a
  // claim that ended and a newer switch that claimed the game afterwards.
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
 * every path: a commit or a release that arrives after its own claim ended (the
 * backstop, a row that remounted) and a newer switch claimed the game must not
 * free that newer switch, or its apps would run while nothing tells the scan
 * the store is about to change (#840).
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

// For the row's toast: the switch it started is not the one main is holding.
const SWITCH_TAKEN_OVER_ERROR =
  'Another profile switch of this game is running, so this one did not change the profile.'
const SWITCH_ENDED_ERROR =
  'This profile switch had already ended, so it did not change the profile. Try again.'
const SWITCH_OTHER_TARGET_ERROR =
  'This profile switch was started for another profile, so it did not change the profile.'

/**
 * Why `set-active-profile` must not write this commit, or `undefined` when it
 * may. Asked before anything is written or cancelled (Astra on #1176): the
 * token used to protect only the claim, so an older switch's commit, or one
 * whose claim had ended, still wrote the store and cancelled the leaving
 * profile's pending consent prompt, under a newer switch of the same game.
 *
 * With a token, the commit has to be the game's current claim and move to the
 * profile that claim names. Without one (a switch with nothing to move never
 * claims), no claim may hold the game. Which claim to end after a refusal is
 * still the token's to say: only one still current is ended.
 */
export function getProfileSwitchCommitRefusal(
  gameKey: string,
  token: string | undefined,
  profileId: string
): string | undefined {
  const claim = claims.get(gameKey)
  if (!claim) {
    if (token !== undefined) return SWITCH_ENDED_ERROR
    // A switch still planning or closing apps has no claim yet (#1178).
    return runningSwitches.has(gameKey) ? SWITCH_TAKEN_OVER_ERROR : undefined
  }
  if (claim.token !== token) return SWITCH_TAKEN_OVER_ERROR
  return claim.incomingProfileId === profileId ? undefined : SWITCH_OTHER_TARGET_ERROR
}

/**
 * The refusal for a profile switch, a Launch and Relaunch missing apps while
 * `gameKey`'s switch is held, or `undefined` (Astra on #1176). Asked before
 * anything is closed or started. Between the switch's reply and its commit the
 * store still names the profile being left, so a launch would start that
 * profile's apps while the scan judges the game by the incoming one, and a
 * second switch would plan against the profile being left, so the first
 * switch's apps would keep running beside its own. The row turns these away
 * too, but its flag is renderer state a remount resets, and a switch that only
 * closes apps arms no settle window. The cost: a renderer that reloads
 * mid-switch keeps its window, so its claim holds the game until the backstop.
 * Close Apps is not asked: it is how the user stops a switch.
 */
export function getProfileSwitchLaunchRefusal(
  gameKey: string
): { success: false; error: string } | undefined {
  return isProfileSwitchActive(gameKey)
    ? {
        success: false,
        error: "This game's last profile switch is still finishing. Try again in a moment."
      }
    : undefined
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
 * Mark `gameKey`'s switch as running from its launch registration, before
 * anything is read or closed, until the returned end is called (#1178). The
 * switch calls the end in the `finally` that unregisters its controller, after
 * it has taken its claim on the paths that take one, so `isProfileSwitchActive`
 * answers true without a gap from the registration to the commit.
 */
export function beginProfileSwitch(gameKey: string): () => void {
  const mark = Symbol(gameKey)
  runningSwitches.set(gameKey, mark)
  return () => {
    if (runningSwitches.get(gameKey) === mark) runningSwitches.delete(gameKey)
  }
}

/**
 * Whether a switch of `gameKey` is running or held: the one question every
 * check that keeps a game still during its switch asks (Astra on #1176,
 * #1178). Nothing else may start, switch or change the game's active profile
 * then. The scan's view is not this: it follows the claim alone
 * (`getProfileSwitchTargets`), since the incoming profile's apps only run
 * after the close phase.
 */
export function isProfileSwitchActive(gameKey: string): boolean {
  return runningSwitches.has(gameKey) || claims.has(gameKey)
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
