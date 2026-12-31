import { afterEach, expect, test, vi } from 'vitest'

// #878: which games an automatic close must not take a companion from. The
// integration suite (`endEachGroup.test.ts`) covers the ways a game is running
// or starting; these are the two answers no simulated machine can give it.

const launchState = vi.hoisted(() => ({
  launchingGameKey: null as string | null,
  settleGameKey: null as string | null,
  settleUntil: null as number | null,
  watchers: {} as Record<string, { origin: string; phase: string }>
}))

vi.mock('../../src/main/profiles', () => ({ getStoredProfiles: () => ({ ac: {}, acc: {} }) }))
vi.mock('../../src/main/processes/gameIdentity', () => ({
  getArmedGameExeNames: (gameKey: string) => new Set([`${gameKey}.exe`])
}))
vi.mock('../../src/main/processes/launchState', () => ({ getMainLaunchState: () => launchState }))
vi.mock('../../src/main/processes/state', () => ({
  runningProcesses: new Map(),
  isLaunchActiveForGame: () => false
}))

import { getLiveGameKeys } from '../../src/main/processes/liveGames'

const read = (...names: string[]) => ({ processNames: new Set(names), succeeded: true })

afterEach(() => {
  launchState.watchers = {}
})

test('a failed read makes every game live, since it cannot say that one is not (#878)', () => {
  expect(getLiveGameKeys(read('acc.exe'))).toEqual(['acc'])
  expect(getLiveGameKeys({ processNames: new Set(), succeeded: false })).toEqual(['ac', 'acc'])
})

test('a watcher counts while it waits for a Launch, not while it waits for any game (#878)', () => {
  launchState.watchers = { acc: { origin: 'launch', phase: 'waiting' } }
  expect(getLiveGameKeys(read())).toEqual(['acc'])

  // Waits all day for a game nobody started, and would hold its apps all day.
  launchState.watchers = { acc: { origin: 'outside', phase: 'waiting' } }
  expect(getLiveGameKeys(read())).toEqual([])
})
