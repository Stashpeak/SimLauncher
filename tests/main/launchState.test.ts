/**
 * Main owns the launch state and pushes it with a revision (#987 criterion 4).
 *
 * The renderer's lock started idle on every mount of the game list, and a
 * settings save remounts it mid-launch. Main now serves its state on a read and
 * pushes every change, each with a revision that only ever goes up, so the
 * renderer can drop a late reply to its read.
 *
 * The tests that need a real launch sequence (the settle window a launch arms)
 * live with the spawn harness in `processes.test.ts`.
 */
import { beforeEach, expect, test, vi } from 'vitest'

import type { MainLaunchState } from '../../src/shared/launchState'

async function load() {
  vi.resetModules()
  const launchState = await import('../../src/main/processes/launchState')
  const state = await import('../../src/main/processes/state')
  const send = vi.fn<(channel: string, payload: unknown) => void>()
  launchState.initLaunchState(send)
  const pushes = () =>
    send.mock.calls
      .filter(([channel]) => channel === 'launch-state-changed')
      .map(([, payload]) => payload as MainLaunchState)
  return { launchState, state, send, pushes }
}

let loaded: Awaited<ReturnType<typeof load>>

beforeEach(async () => {
  loaded = await load()
})

test('the first read is revision 1 and idle', () => {
  expect(loaded.launchState.getMainLaunchState()).toEqual({
    revision: 1,
    launchingGameKey: null,
    launchingOrigin: null,
    settleUntil: null,
    settleGameKey: null,
    switchingGameKeys: [],
    watchers: {}
  })
})

test('revision increases on every change and never repeats', () => {
  const { launchState, state } = loaded
  const seen = [launchState.getMainLaunchState().revision]

  const controller = state.registerActiveLaunch('ac')
  seen.push(launchState.getMainLaunchState().revision)
  launchState.armLaunchSettle('ac', 50_000)
  seen.push(launchState.getMainLaunchState().revision)
  state.unregisterActiveLaunch('ac', controller)
  seen.push(launchState.getMainLaunchState().revision)

  // Start, settle and finish each bump it by exactly one.
  expect(seen).toEqual([1, 2, 3, 4])
})

// A change that changes nothing is not a change: a push with no news would
// only cost the renderer a render.
test('an unregister that removes nothing neither bumps nor pushes', () => {
  const { launchState, state, pushes } = loaded
  const current = state.registerActiveLaunch('ac')
  const revision = launchState.getMainLaunchState().revision
  const pushCount = pushes().length

  // A stale controller: the newer one stays registered.
  state.unregisterActiveLaunch('ac', new AbortController())

  expect(launchState.getMainLaunchState().revision).toBe(revision)
  expect(pushes()).toHaveLength(pushCount)
  expect(launchState.getMainLaunchState().launchingGameKey).toBe('ac')
  state.unregisterActiveLaunch('ac', current)
})

test('pushes launch-state-changed when a launch starts and when it ends', () => {
  const { state, pushes } = loaded

  const controller = state.registerActiveLaunch('ac')
  state.unregisterActiveLaunch('ac', controller)

  expect(pushes()).toEqual([
    expect.objectContaining({ revision: 2, launchingGameKey: 'ac', launchingOrigin: 'user' }),
    expect.objectContaining({ revision: 3, launchingGameKey: null, launchingOrigin: null })
  ])
})

// An abort stops the sequence; the sequence's own `finally` is what ends the
// launch, so the abort itself is not a state change.
test('an abort leaves the launch in place until its sequence unregisters', () => {
  const { launchState, state, pushes } = loaded
  const controller = state.registerActiveLaunch('ac')
  const pushCount = pushes().length

  state.abortActiveLaunches('ac')

  expect(pushes()).toHaveLength(pushCount)
  expect(launchState.getMainLaunchState().launchingGameKey).toBe('ac')
  state.unregisterActiveLaunch('ac', controller)
  expect(launchState.getMainLaunchState().launchingGameKey).toBeNull()
})

test('the settle window names the game that armed it', () => {
  const { launchState, pushes } = loaded

  launchState.armLaunchSettle('iracing', 42_000)

  expect(launchState.getMainLaunchState()).toMatchObject({
    settleUntil: 42_000,
    settleGameKey: 'iracing'
  })
  expect(pushes().at(-1)).toMatchObject({ settleUntil: 42_000, settleGameKey: 'iracing' })
})

test('a read returns a copy the caller cannot change', () => {
  const { launchState } = loaded
  const read = launchState.getMainLaunchState()
  read.watchers.ac = { origin: 'launch', phase: 'waiting' }
  read.launchingGameKey = 'ac'

  expect(launchState.getMainLaunchState()).toMatchObject({ launchingGameKey: null, watchers: {} })
})

// Nothing sets a watcher until #987's watcher PR, but the shape ships now so the
// IPC contract changes once.
test('setWatcherState publishes a watcher and its removal', () => {
  const { launchState, pushes } = loaded

  launchState.setWatcherState('ac', { origin: 'launch', phase: 'waiting' })
  expect(pushes().at(-1)).toMatchObject({
    revision: 2,
    watchers: { ac: { origin: 'launch', phase: 'waiting' } }
  })

  launchState.setWatcherState('ac', null)
  expect(pushes().at(-1)).toMatchObject({ revision: 3, watchers: {} })

  // Removing a watcher that is not there changes nothing.
  launchState.setWatcherState('ac', null)
  expect(launchState.getMainLaunchState().revision).toBe(3)
})

// Before the window exists there is nobody to push to; the change still counts,
// and the renderer's read at mount picks it up.
test('a change before a sender is wired still bumps the revision', async () => {
  vi.resetModules()
  const launchState = await import('../../src/main/processes/launchState')
  const state = await import('../../src/main/processes/state')

  state.registerActiveLaunch('ac')

  expect(launchState.getMainLaunchState()).toMatchObject({ revision: 2, launchingGameKey: 'ac' })
})
