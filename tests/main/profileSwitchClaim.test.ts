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

/** Every game a test here claims, so `afterEach` can release them all. */
const GAME_KEYS = ['ac', 'iracing'] as const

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
  const claimFor = (gameKey: string, owner: Owner) =>
    claim.claimProfileSwitch(gameKey, owner as unknown as WebContents)
  return { launchState, claim, pushes, claimFor }
}

let loaded: Awaited<ReturnType<typeof load>>

beforeEach(async () => {
  loaded = await load()
})

// Every backstop a test armed is a timer on this module instance. Released here
// whatever the test did, which clears it, so nothing ticks into the next test
// (the #1159 leak shape, fixed for the running-apps poll by #1170).
afterEach(() => {
  GAME_KEYS.forEach((gameKey) => loaded.claim.releaseProfileSwitch(gameKey))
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

// The commit releases without a token: once `set-active-profile` has answered,
// the store is the truth for that game, whoever claimed it.
test('a release without a token frees any claim for that game, and only that game', () => {
  const { claim, claimFor } = loaded
  const owner = createOwner(1)
  claimFor('ac', owner)
  claimFor('iracing', owner)

  claim.releaseProfileSwitch('ac')

  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)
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
  claim.releaseProfileSwitch('iracing')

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
    { gameKey: 'ac', ownerId: 7, ageMs: 3_500, backstopArmed: false }
  ])
  vi.restoreAllMocks()
})
