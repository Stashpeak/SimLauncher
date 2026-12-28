import type { ChildProcess } from 'child_process'
import inspector from 'inspector'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

// #867. The snapshot is read over the main inspector during a repro, so the
// two things that matter are that it reports what the guards decide on and
// that reading it changes nothing.

const storeData: Record<string, unknown> = {}

vi.mock('../../src/main/store', () => ({
  getStoredStringRecord: vi.fn((key: string) => {
    const value = storeData[key]
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : {}
  }),
  store: { get: vi.fn((key: string) => storeData[key]) }
}))

// Every .exe "exists", so the configured game path passes isValidExePath.
vi.mock('fs', () => ({
  default: {
    existsSync: (filePath: unknown) => typeof filePath === 'string' && /\.exe$/i.test(filePath)
  }
}))

import {
  DEBUG_STATE_GLOBAL,
  buildDebugState,
  installDebugStateHook
} from '../../src/main/debugState'
import { AUTO_CLOSE_GRACE_MS, observeProcessScan } from '../../src/main/processes/autoClose'
import {
  cancelPendingElevatedHandoffs,
  gamesSeenRunning,
  hasPendingElevatedHandoffForPath,
  registerActiveLaunch,
  registerPendingElevatedHandoff,
  runningProcesses,
  unregisterActiveLaunch
} from '../../src/main/processes/state'

const GAME = 'C:\\Games\\LMU\\LeMansUltimate.exe'
const TOOL = 'C:\\Tools\\Tool.exe'

beforeEach(() => {
  storeData.gamePaths = { lmu: GAME }
  storeData.profiles = {
    lmu: {
      activeProfileId: 'vr',
      profiles: [
        { id: 'tv', name: 'TV' },
        {
          id: 'vr',
          name: 'VR',
          gameArgs: '-vr -secret-token',
          closeAppsOnGameExit: true,
          utilities: [{ id: 'customapp1', enabled: true }]
        }
      ]
    }
  }
  storeData.appPaths = { customapp1: TOOL }
  storeData.customSlots = 1
})

// Launches registered by a test, released even when it fails, so a leftover
// controller cannot make a later test's game read as mid-launch.
const launches: AbortController[] = []

afterEach(() => {
  launches.splice(0).forEach((controller) => unregisterActiveLaunch('lmu', controller))
  Reflect.deleteProperty(globalThis, DEBUG_STATE_GLOBAL)
  cancelPendingElevatedHandoffs()
  runningProcesses.clear()
  gamesSeenRunning.clear()
  vi.clearAllTimers()
  vi.useRealTimers()
})

test('publishes nothing unless the main inspector is open', () => {
  expect(installDebugStateHook(() => false)).toBe(false)
  expect(DEBUG_STATE_GLOBAL in globalThis).toBe(false)

  // The default gate is the real inspector, which a plain test run does not open.
  expect(installDebugStateHook()).toBe(inspector.url() !== undefined)
})

test('with the inspector open, the global returns the snapshot', () => {
  expect(installDebugStateHook(() => true)).toBe(true)
  const read = (globalThis as Record<string, unknown>)[DEBUG_STATE_GLOBAL] as () => unknown
  expect(read()).toMatchObject({ launchGate: { sequencesRunning: [] } })
})

test('reports a launch, the handoff a game close would cancel with it, and the effective profile', () => {
  const controller = registerActiveLaunch('lmu')
  launches.push(controller)
  const cancel = vi.fn()
  registerPendingElevatedHandoff(7, {
    gameKey: 'lmu',
    appKey: 'customapp1',
    appPath: TOOL,
    cancel
  })
  registerPendingElevatedHandoff(8, { gameKey: 'acc', appPath: TOOL, cancel: vi.fn() })
  runningProcesses.set('game', {
    process: { pid: 4242 } as ChildProcess,
    path: GAME,
    name: 'LeMansUltimate.exe',
    gameKey: 'lmu',
    isGame: true
  })

  const snapshot = buildDebugState()

  expect(snapshot.processState.activeLaunches).toEqual([
    expect.objectContaining({ gameKey: 'lmu', aborted: false, sameGameHandoffIds: [7] })
  ])
  expect(snapshot.processState.pendingElevatedHandoffs).toEqual([
    expect.objectContaining({ handoffId: 7, gameKey: 'lmu', appKey: 'customapp1', appPath: TOOL }),
    expect.objectContaining({ handoffId: 8, gameKey: 'acc' })
  ])
  expect(snapshot.processState.runningProcesses).toEqual([
    expect.objectContaining({ pid: 4242, gameKey: 'lmu', isGame: true })
  ])
  expect(snapshot.effectiveProfiles).toEqual([
    expect.objectContaining({
      gameKey: 'lmu',
      activeProfileId: 'vr',
      closeAppsOnGameExit: true,
      launchEntries: expect.arrayContaining([
        { key: 'lmu', path: GAME, hasArgs: true },
        { key: 'customapp1', path: TOOL, hasArgs: false }
      ])
    })
  ])

  // JSON-safe, so a CDP `returnByValue` read gets all of it, and the game's
  // arguments are not in it.
  const json = JSON.stringify(snapshot)
  expect(JSON.parse(json)).toEqual(snapshot)
  expect(json).not.toContain('secret-token')

  // Read-only: nothing was aborted, cancelled or pruned by looking.
  expect(controller.signal.aborted).toBe(false)
  expect(cancel).not.toHaveBeenCalled()
  expect(hasPendingElevatedHandoffForPath(TOOL)).toBe(true)
  expect(runningProcesses.size).toBe(1)
})

test('the snapshot hands out a copy of the secondary executables, not the stored list', () => {
  const vr = (storeData.profiles as { lmu: { profiles: Array<Record<string, unknown>> } }).lmu
    .profiles[1]
  vr.trackedProcessPaths = ['LMUSecondary.exe']

  const [lmu] = buildDebugState().effectiveProfiles
  lmu.secondaryExecutables.splice(0)

  expect(vr.trackedProcessPaths).toEqual(['LMUSecondary.exe'])
})

test('a cancel predicate still receives the registered handoff object itself', () => {
  const entry = { gameKey: 'lmu', appKey: 'customapp1', appPath: TOOL, cancel: vi.fn() }
  registerPendingElevatedHandoff(9, entry)
  const seen: unknown[] = []
  cancelPendingElevatedHandoffs('lmu', (candidate) => {
    seen.push(candidate)
    return true
  })
  expect(seen).toEqual([entry])
  expect(seen[0]).toBe(entry)
  expect(entry.cancel).toHaveBeenCalledOnce()
})

test('shows an armed auto-close with its deadline, without firing or cancelling it', () => {
  vi.useFakeTimers()
  // A session long enough to count, then a scan that no longer sees the game.
  gamesSeenRunning.set('lmu', performance.now() - 10 * 60_000)
  observeProcessScan({ processNames: new Set(['tool.exe']), succeeded: true })

  const [lmu] = buildDebugState().autoClose
  expect(lmu).toMatchObject({
    gameKey: 'lmu',
    armed: true,
    watchedExeNames: ['lemansultimate.exe'],
    pendingClose: { armedProfileId: 'vr', stillSameArming: true }
  })
  expect(lmu.pendingClose?.firesInMs).toBeGreaterThan(0)
  expect(lmu.pendingClose?.firesInMs).toBeLessThanOrEqual(AUTO_CLOSE_GRACE_MS)

  // Still pending after the read.
  expect(buildDebugState().autoClose[0].pendingClose).toBeDefined()
})

test('shows an armed game watcher without changing it, and why the last one ended (#987)', async () => {
  // The instance debugState.ts reads: this file never resets its modules.
  const { armLaunchWatcher, disarmGameWatcher, isGameWatcherArmed } =
    await import('../../src/main/processes/gameWatcher')
  expect(armLaunchWatcher('lmu', [])).toEqual({ armed: true })
  try {
    expect(buildDebugState().gameWatchers.armed).toEqual([
      expect.objectContaining({
        gameKey: 'lmu',
        origin: 'launch',
        phase: 'waiting',
        ownNames: ['lemansultimate.exe'],
        launcherName: undefined,
        closeAppsSinceArmed: false
      })
    ])
    expect(isGameWatcherArmed('lmu')).toBe(true)
  } finally {
    disarmGameWatcher('lmu', 'test over')
  }
  expect(buildDebugState().gameWatchers).toMatchObject({
    armed: [],
    lastDisarmReasons: { lmu: 'test over' }
  })
})
