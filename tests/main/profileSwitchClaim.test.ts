/**
 * A profile switch is held in main until it commits (#987 criterion 3, #840).
 *
 * Between `switch-profile-apps` returning and the row's `set-active-profile`
 * commit, main used to know nothing about the switch: the store still named the
 * profile being left while the new one's apps were already running. Main now
 * holds a claim for that span. These tests pin the claim itself: who holds it,
 * what releases it, and that a claim nobody releases cannot outlive its
 * backstop. The IPC wiring is pinned in `ipcLaunch.test.ts` (the switch hands
 * the claim out, `release-profile-switch` frees it) and in
 * `configProfileSwitchHandoff.test.ts` (the commit frees it).
 */
import type { WebContents } from 'electron'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { MainLaunchState } from '../../src/shared/launchState'

type Listener = () => void

/** The two members of a WebContents the claim uses, plus a way to destroy it. */
function createOwner(id: number) {
  const destroyedListeners: Listener[] = []
  return {
    id,
    once: vi.fn((event: string, listener: Listener) => {
      if (event === 'destroyed') destroyedListeners.push(listener)
    }),
    destroy: () => destroyedListeners.splice(0).forEach((listener) => listener())
  }
}

type Owner = ReturnType<typeof createOwner>

async function load() {
  vi.resetModules()
  const launchState = await import('../../src/main/processes/launchState')
  const claim = await import('../../src/main/processes/switchClaim')
  const send = vi.fn<(channel: string, payload: unknown) => void>()
  launchState.initLaunchState(send)
  const pushes = () =>
    send.mock.calls
      .filter(([channel]) => channel === 'launch-state-changed')
      .map(([, payload]) => payload as MainLaunchState)
  // Every claim a test takes, so `afterEach` can release each by its token.
  const taken: [gameKey: string, token: string][] = []
  const claimFor = (gameKey: string, owner: Owner, incomingProfileId = 'incoming') => {
    const token = claim.claimProfileSwitch(
      gameKey,
      owner as unknown as WebContents,
      incomingProfileId
    )
    taken.push([gameKey, token])
    return token
  }
  // Set before any claim, as `running.ts` sets it at load.
  const abandoned = vi.fn()
  claim.setProfileSwitchAbandonedHandler(abandoned)
  return { launchState, claim, pushes, claimFor, abandoned, taken }
}

let loaded: Awaited<ReturnType<typeof load>>

beforeEach(async () => {
  loaded = await load()
})

// Every backstop a test armed is a timer on this module instance. Released here
// whatever the test did, which clears it, so nothing ticks into the next test
// (the #1159 leak shape, fixed for the running-apps poll by #1170).
afterEach(() => {
  loaded.taken.forEach(([gameKey, token]) => loaded.claim.releaseProfileSwitch(gameKey, token))
  vi.useRealTimers()
})

test('a claim is in flight for its game only, until it is released', () => {
  const { claim, claimFor } = loaded
  const owner = createOwner(1)

  expect(claim.isProfileSwitchInFlight()).toBe(false)
  const token = claimFor('ac', owner)

  expect(typeof token).toBe('string')
  expect(claim.isProfileSwitchInFlight('ac')).toBe(true)
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(false)
  // No game: any switch at all, which is what the busy check asks.
  expect(claim.isProfileSwitchInFlight()).toBe(true)

  claim.releaseProfileSwitch('ac', token)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
  expect(claim.isProfileSwitchInFlight()).toBe(false)
})

// A late release from an older switch must not free the switch that replaced
// it. One claim per game, so the newer claim is the only one there is.
test('a release with another token leaves the claim alone', () => {
  const { claim, claimFor } = loaded
  const owner = createOwner(1)
  const first = claimFor('ac', owner)
  const second = claimFor('ac', owner)

  expect(second).not.toBe(first)
  claim.releaseProfileSwitch('ac', first)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(true)

  claim.releaseProfileSwitch('ac', second)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
})

// The commit names its claim too (CodeRabbit on #1176). A commit can arrive
// after its own claim ended and a newer switch claimed the game (main refuses
// a second switch only while the first claim is held); it must leave the newer
// claim held, or that switch's apps run with the scan reading a store that is
// about to change (#840). The second claim here stands in for that newer one.
test("an older switch's commit leaves the newer claim of the same game held", () => {
  const { claim, claimFor, abandoned } = loaded
  const owner = createOwner(1)
  const older = claimFor('ac', owner, 'loud')
  const newer = claimFor('ac', owner, 'quiet')
  claimFor('iracing', owner)

  claim.commitProfileSwitch('ac', older)
  expect(claim.getProfileSwitchTargets().get('ac')).toBe('quiet')

  claim.commitProfileSwitch('ac', newer)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
  // Only that game's claim, and quietly.
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)
  expect(abandoned).not.toHaveBeenCalled()
})

test("a claim change shows in main's launch state and is pushed", () => {
  const { launchState, claim, pushes, claimFor } = loaded
  const token = claimFor('ac', createOwner(1))

  expect(launchState.getMainLaunchState()).toMatchObject({
    revision: 2,
    switchingGameKeys: ['ac']
  })
  expect(pushes().at(-1)).toMatchObject({ revision: 2, switchingGameKeys: ['ac'] })

  claim.releaseProfileSwitch('ac', token)
  expect(pushes().at(-1)).toMatchObject({ revision: 3, switchingGameKeys: [] })
})

// The token is the right to release, so it stays in main: the renderer gets
// its own copy in the switch's reply, and every subscriber gets the push.
test('the pushed state names the game, never the token', () => {
  const { pushes, claimFor } = loaded
  const token = claimFor('ac', createOwner(1))

  expect(JSON.stringify(pushes())).not.toContain(token)
})

test('a release that frees nothing neither bumps nor pushes', () => {
  const { launchState, claim, pushes, claimFor } = loaded
  const token = claimFor('ac', createOwner(1))
  const revision = launchState.getMainLaunchState().revision
  const pushCount = pushes().length

  claim.releaseProfileSwitch('ac', 'not-the-token')
  claim.releaseProfileSwitch('iracing', token)

  expect(launchState.getMainLaunchState().revision).toBe(revision)
  expect(pushes()).toHaveLength(pushCount)
  claim.releaseProfileSwitch('ac', token)
})

test('the claim is released when the owning webContents is destroyed', () => {
  const { claim, claimFor } = loaded
  const owner = createOwner(1)
  const other = createOwner(2)
  claimFor('ac', owner)
  claimFor('iracing', other)

  owner.destroy()

  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
  // Another window's claim is its own.
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)
})

// One listener per owner for its whole life, not one per switch: a player who
// switches profiles all evening must not pile listeners onto the window.
test('an owner is watched once, however many switches it claims', () => {
  const { claim, claimFor } = loaded
  const owner = createOwner(1)

  const first = claimFor('ac', owner)
  claim.releaseProfileSwitch('ac', first)
  claimFor('ac', owner)
  claimFor('iracing', owner)

  expect(owner.once).toHaveBeenCalledTimes(1)
  owner.destroy()
  expect(claim.isProfileSwitchInFlight()).toBe(false)
})

// The backstop starts when the switch hands the claim to the renderer, not
// when it is taken: the switch's own sequence can run for minutes (launch
// delays, consent prompts), and its controller covers that span.
test('the backstop releases an abandoned claim after 60 s', () => {
  vi.useFakeTimers()
  const { claim, claimFor } = loaded
  const token = claimFor('ac', createOwner(1))

  // Taken, but the switch has not handed it over: no clock runs yet.
  vi.advanceTimersByTime(10 * 60_000)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(true)

  claim.armProfileSwitchBackstop('ac', token)
  vi.advanceTimersByTime(claim.PROFILE_SWITCH_CLAIM_BACKSTOP_MS - 1)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(true)

  vi.advanceTimersByTime(1)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
  expect(claim.PROFILE_SWITCH_CLAIM_BACKSTOP_MS).toBe(60_000)
})

test('a released claim leaves no backstop timer behind', () => {
  vi.useFakeTimers()
  const { claim, claimFor } = loaded
  const token = claimFor('ac', createOwner(1))
  claim.armProfileSwitchBackstop('ac', token)
  expect(vi.getTimerCount()).toBe(1)

  claim.releaseProfileSwitch('ac', token)

  expect(vi.getTimerCount()).toBe(0)
})

// A backstop armed for an older claim must not release the newer one when it
// fires, and the newer claim's own clock is the only one running.
test("a replaced claim's backstop cannot release its successor", () => {
  vi.useFakeTimers()
  const { claim, claimFor } = loaded
  const owner = createOwner(1)
  const first = claimFor('ac', owner)
  claim.armProfileSwitchBackstop('ac', first)

  vi.advanceTimersByTime(30_000)
  claimFor('ac', owner)
  vi.advanceTimersByTime(30_000)

  expect(claim.isProfileSwitchInFlight('ac')).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test('arming the backstop of a claim already released does nothing', () => {
  vi.useFakeTimers()
  const { claim, claimFor } = loaded
  const token = claimFor('ac', createOwner(1))
  claim.releaseProfileSwitch('ac', token)

  claim.armProfileSwitchBackstop('ac', token)

  expect(vi.getTimerCount()).toBe(0)
})

test('the debug snapshot shows each claim with its owner and age', () => {
  const { claim, claimFor } = loaded
  vi.spyOn(Date, 'now').mockReturnValue(1_000)
  claimFor('ac', createOwner(7))

  expect(claim.describeProfileSwitchClaims(4_500)).toEqual([
    { gameKey: 'ac', ownerId: 7, incomingProfileId: 'incoming', ageMs: 3_500, backstopArmed: false }
  ])
  vi.restoreAllMocks()
})

// What the running-apps scan judges the game by while the switch is held
// (#840). Gone with the claim, so a released switch is judged by the store.
test('a claim names the profile its game is switching to, until it ends', () => {
  const { claim, claimFor } = loaded
  const owner = createOwner(1)
  const first = claimFor('ac', owner, 'loud')

  expect(claim.getProfileSwitchTargets().get('ac')).toBe('loud')
  expect(claim.getProfileSwitchTargets().get('iracing')).toBeUndefined()

  // A newer switch of the same game names its own target, and the older
  // token's late release leaves it standing.
  const second = claimFor('ac', owner, 'quiet')
  claim.releaseProfileSwitch('ac', first)
  expect(claim.getProfileSwitchTargets().get('ac')).toBe('quiet')

  claim.commitProfileSwitch('ac', second)
  expect(claim.getProfileSwitchTargets().get('ac')).toBeUndefined()
})

// A switch that ends without its commit has to be published (#840): the scan
// drew the incoming profile, the store kept the old one, and the next scan
// compares equal to the last snapshot sent. Each way a claim is abandoned
// calls the handler once; the commit and a replacement do not.
test('every end without a commit calls the abandoned handler, and nothing else does', () => {
  vi.useFakeTimers()
  const { claim, claimFor, abandoned } = loaded
  const owner = createOwner(1)

  // Committed, replaced, or a release that frees nothing: no call.
  claim.commitProfileSwitch('ac', claimFor('ac', owner))
  const replaced = claimFor('ac', owner)
  const current = claimFor('ac', owner)
  claim.releaseProfileSwitch('ac', replaced)
  claim.releaseProfileSwitch('iracing', current)
  expect(abandoned).not.toHaveBeenCalled()

  // The row's release with its token (a cancel, a late refusal, an error).
  claim.releaseProfileSwitch('ac', current)
  expect(abandoned).toHaveBeenCalledTimes(1)

  // The backstop.
  const timedOut = claimFor('ac', owner)
  claim.armProfileSwitchBackstop('ac', timedOut)
  vi.advanceTimersByTime(claim.PROFILE_SWITCH_CLAIM_BACKSTOP_MS)
  expect(abandoned).toHaveBeenCalledTimes(2)

  // The owner's window going away, once for all its claims.
  claimFor('ac', owner)
  claimFor('iracing', owner)
  owner.destroy()
  expect(abandoned).toHaveBeenCalledTimes(3)
})

// The commit is the one end that stays quiet: `set-active-profile` publishes
// itself, with the store already naming what the claim did.
test('a commit frees its claim without the handler', () => {
  const { claim, claimFor, abandoned } = loaded
  const token = claimFor('ac', createOwner(1))
  claimFor('iracing', createOwner(1))

  claim.commitProfileSwitch('ac', token)

  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)
  expect(abandoned).not.toHaveBeenCalled()
})
