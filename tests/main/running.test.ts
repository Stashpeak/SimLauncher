import type { ChildProcess } from 'child_process'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { ProcessNameMismatchWarningEntry } from '../../src/main/processes/types'

const readRunningProcessNamesMock = vi.fn()
const pruneUnclosedProcessesMock = vi.fn()
// Configured paths whose image NAME is in the tasklist but which nothing is
// actually running at — the #674 collision shape. Empty by default, so every
// test written before it keeps its exact meaning.
const collidingPaths = new Set<string>()
// Configured paths whose image NAME is in the tasklist but whose specific
// path the poll could not confirm or rule out — the real `unknown` shape
// (win32KillUtils.ts's undecidable branch, mirrored by
// `resolveTrackedPathStates`), distinct from `collidingPaths` above, which is
// a CONFIRMED miss. #961 depends on telling the two apart: `unknown` must not
// read as "the game is back". Empty by default, same reason as `collidingPaths`.
const unknownPaths = new Set<string>()
// Callbacks run while a poll's `resolveTrackedPathStates` mock is still
// "resolving" (see the `await Promise.resolve()` below), modelling work that
// lands on the real module during the window the REAL `resolveTrackedPathStates`
// spends awaiting `findProcessesByName`'s PowerShell enumeration (#961 round 2:
// spawn.ts's exit handler storing a warning mid-poll, racing this tick's
// already-sampled `pathStates`).
const duringResolve: Array<() => void> = []

async function loadRunningModule(opts?: {
  profiles?: Record<string, unknown>
  gamePaths?: Record<string, string>
  appPaths?: Record<string, string>
  trackablePaths?: string[]
  // Paths that must answer "gone" to existsSync while everything else answers
  // "there" — a game whose exe moved, was uninstalled, or sits on a share that
  // dropped (#794). Compared case-insensitively, like every other path in this
  // codebase.
  missingPaths?: string[]
}) {
  // utils.isValidExePath checks fs.existsSync; pretend every .exe exists so
  // adoption (which validates the configured game path) works host-independently.
  // Slashes as well as case: `isValidExePath` runs `path.resolve` BEFORE
  // `existsSync`, so what reaches this mock is backslashed regardless of how the
  // fixture wrote it. Comparing raw strings made the missing set silently never
  // match, which is a green test asserting nothing.
  const normalizeForFixture = (value: string) => value.toLowerCase().replace(/\//g, '\\')
  const missing = new Set((opts?.missingPaths ?? []).map(normalizeForFixture))
  vi.doMock('fs', () => ({
    default: {
      existsSync: (filePath: unknown) =>
        typeof filePath === 'string' &&
        /\.exe$/i.test(filePath) &&
        !missing.has(normalizeForFixture(filePath))
    }
  }))

  const tasklistMock = {
    readRunningProcessNames: readRunningProcessNamesMock,
    invalidateProcessNameCache: vi.fn()
  }
  vi.doMock('./tasklist', () => tasklistMock)
  vi.doMock('/src/main/processes/tasklist.ts', () => tasklistMock)
  vi.doMock('../../src/main/processes/tasklist', () => tasklistMock)
  vi.doMock('../../src/main/processes/tasklist.ts', () => tasklistMock)

  // A COPY of the name-only fold, plus `collidingPaths` as the path dimension.
  // This suite mocks the module that owns the #674 decision rule, so it cannot
  // pin the rule (configuredPathState.test.ts does, against the real one) and it
  // cannot pin the pid cache (processes.test.ts does, with a real snapshot).
  // What it pins is that the POLL asks a path question at all, which is
  // observable precisely because `collidingPaths` can disagree with the names.
  const pathResolutionMock = {
    resolveTrackedPathStates: async (
      snapshot: { processNames: Set<string>; succeeded: boolean },
      configuredPaths: string[]
    ) => {
      const states = new Map<string, string>()
      await Promise.resolve()
      duringResolve.splice(0).forEach((fn) => fn())
      if (!snapshot.succeeded) {
        return states
      }
      configuredPaths.forEach((configuredPath) => {
        const name = configuredPath.split(/[\\/]/).pop()?.toLowerCase() ?? ''
        if (!snapshot.processNames.has(name)) {
          states.set(configuredPath, 'not-running')
          return
        }
        states.set(
          configuredPath,
          unknownPaths.has(configuredPath)
            ? 'unknown'
            : collidingPaths.has(configuredPath)
              ? 'not-running'
              : 'running'
        )
      })
      return states
    },
    isTrackedPathRunning: (state?: string) => state !== 'not-running'
  }
  vi.doMock('./pathResolution', () => pathResolutionMock)
  vi.doMock('/src/main/processes/pathResolution.ts', () => pathResolutionMock)
  vi.doMock('../../src/main/processes/pathResolution', () => pathResolutionMock)
  vi.doMock('../../src/main/processes/pathResolution.ts', () => pathResolutionMock)

  const killMock = {
    pruneUnclosedProcesses: pruneUnclosedProcessesMock,
    // Its own behaviour is covered in processes.test.ts against the real store;
    // here it only has to not be undefined, since every assertion in this file
    // is about the app list or the poll cadence.
    getClosableLaunchedAppGameKeys: vi.fn(() => new Set<string>()),
    killLaunchedApps: vi.fn(),
    killProfileApps: vi.fn()
  }
  vi.doMock('./kill', () => killMock)
  vi.doMock('/src/main/processes/kill.ts', () => killMock)
  vi.doMock('../../src/main/processes/kill', () => killMock)
  vi.doMock('../../src/main/processes/kill.ts', () => killMock)

  const profilesMock = {
    getStoredProfiles: vi.fn(() => opts?.profiles ?? {}),
    // Resolves the fixture rather than returning undefined (CodeRabbit on
    // #834). It used to answer `undefined` unconditionally, which fed
    // `undefined` into the predicate below and therefore always said "tracked":
    // a `trackingEnabled: false` fixture could not reach the pruning or
    // tracked-app paths at all, and the comment under it claimed otherwise.
    // Nothing was silently passing yet, because no test had tried, but the next
    // one to write that fixture would have got a green test for no reason.
    getActiveStoredProfile: vi.fn((entry: unknown) => {
      const set = entry as { activeProfileId?: string; profiles?: { id: string }[] } | undefined
      return Array.isArray(set?.profiles)
        ? set.profiles.find((profile) => profile.id === set.activeProfileId) || set.profiles[0]
        : entry
    }),
    getProfileTrackablePaths: vi.fn(() => opts?.trackablePaths ?? []),
    // The real predicate rather than a stub, so a tracking-off fixture is
    // decided by the rule under test and not by the mock.
    isProcessTrackingEnabled: (profile: { trackingEnabled?: boolean } | undefined) =>
      profile?.trackingEnabled !== false
  }
  vi.doMock('../profiles', () => profilesMock)
  vi.doMock('/src/main/profiles.ts', () => profilesMock)
  vi.doMock('../../src/main/profiles', () => profilesMock)
  vi.doMock('../../src/main/profiles.ts', () => profilesMock)

  const storeMock = {
    getStoredStringRecord: vi.fn((key: string) =>
      key === 'gamePaths' ? (opts?.gamePaths ?? {}) : (opts?.appPaths ?? {})
    )
  }
  vi.doMock('../store', () => storeMock)
  vi.doMock('/src/main/store.ts', () => storeMock)
  vi.doMock('../../src/main/store', () => storeMock)
  vi.doMock('../../src/main/store.ts', () => storeMock)

  const runningModule = await import('../../src/main/processes/running')
  const stateModule = await import('../../src/main/processes/state')
  return { runningModule, stateModule }
}

function seedState(stateModule: Awaited<ReturnType<typeof loadRunningModule>>['stateModule']) {
  stateModule.runningProcesses.set('launched', {
    process: {} as ChildProcess,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'iracing',
    isGame: false
  })
  stateModule.unclosedProcesses.set('iracing:c:\\tools\\crewchief.exe', {
    path: 'C:/Tools/CrewChief.exe',
    name: 'CrewChief.exe',
    gameKey: 'iracing',
    error: 'still running',
    reason: 'still_running'
  })
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  collidingPaths.clear()
  unknownPaths.clear()
})

// Monitors a test started and must stop: an unstopped poll keeps rescheduling
// into the next test (the #1159 leak #1170 fixed in processes.test.ts).
const monitorStops: (() => void)[] = []

afterEach(() => {
  monitorStops.splice(0).forEach((stop) => stop())
  vi.useRealTimers()
})

// A failed tasklist read returns an empty Set carrying no signal value.
// Treating it as "everything exited" would wipe running/unclosed state and
// silently drop kill/relaunch controls mid-session (#399).
test('a failed tasklist read does not prune running or unclosed state (#399)', async () => {
  const { runningModule, stateModule } = await loadRunningModule()
  seedState(stateModule)
  readRunningProcessNamesMock.mockResolvedValue({ processNames: new Set(), succeeded: false })

  const apps = await runningModule.getRunningApps()

  expect(stateModule.runningProcesses.size).toBe(1)
  expect(stateModule.unclosedProcesses.size).toBe(1)
  expect(pruneUnclosedProcessesMock).not.toHaveBeenCalled()
  // Launched apps stay surfaced even when the scan is blind.
  expect(apps.map((app) => app.path)).toContain('C:/Tools/SimHub.exe')
})

test('a successful tasklist read prunes processes that are gone', async () => {
  const { runningModule, stateModule } = await loadRunningModule()
  seedState(stateModule)
  readRunningProcessNamesMock.mockResolvedValue({ processNames: new Set(), succeeded: true })

  const apps = await runningModule.getRunningApps()

  expect(stateModule.runningProcesses.size).toBe(0)
  // A predicate now, not the name set (#674). The wiring is what this asserts;
  // what the predicate ANSWERS is pinned where the real resolver runs.
  expect(pruneUnclosedProcessesMock).toHaveBeenCalledWith(expect.any(Function))
  expect(apps).toEqual([])
})

test('a successful tasklist read keeps entries whose exe is still running', async () => {
  const { runningModule, stateModule } = await loadRunningModule()
  seedState(stateModule)
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['simhub.exe', 'crewchief.exe']),
    succeeded: true
  })

  const apps = await runningModule.getRunningApps()

  expect(stateModule.runningProcesses.size).toBe(1)
  expect(apps.map((app) => app.path).sort()).toEqual([
    'C:/Tools/CrewChief.exe',
    'C:/Tools/SimHub.exe'
  ])
})

// --- Adaptive poll cadence (#672) ---
//
// These must stay in sync with the constants in running.ts.
const FAST_SCAN_MS = 2000
const SLOW_SCAN_MS = 12000

// A fixed, large clock so `Date.now() - lastActivityAt` starts well outside the
// 30s post-activity window (lastActivityAt defaults to 0) — otherwise a faked
// clock starting near 0 would read as "just had activity" and force FAST.
const CLOCK_START_MS = 2_000_000_000_000

function createMockWebContents() {
  return {
    once: vi.fn(),
    isDestroyed: vi.fn(() => false),
    send: vi.fn()
  }
}

async function startMonitorHidden(
  runningModule: Awaited<ReturnType<typeof loadRunningModule>>['runningModule']
) {
  vi.useFakeTimers()
  vi.setSystemTime(CLOCK_START_MS)
  readRunningProcessNamesMock.mockResolvedValue({ processNames: new Set(), succeeded: true })
  // Window hidden in the tray + zero tracked processes = the backoff condition.
  runningModule.setRunningAppsWindowVisible(false)
  const webContents = createMockWebContents()
  await runningModule.subscribeRunningApps(webContents as never)
  return webContents
}

test('hidden + empty backs off to the slow scan interval (#672)', async () => {
  const { runningModule } = await loadRunningModule()
  await startMonitorHidden(runningModule)

  // No scan fires on the FAST cadence — the poll has backed off.
  const readsAfterSubscribe = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBe(readsAfterSubscribe)

  // It still fires once the SLOW interval elapses (polling is never stopped).
  await vi.advanceTimersByTimeAsync(SLOW_SCAN_MS - FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(readsAfterSubscribe)
})

test('polling keeps firing on the slow cadence — it is never stopped (#672)', async () => {
  const { runningModule } = await loadRunningModule()
  await startMonitorHidden(runningModule)

  let reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(SLOW_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)

  // A second slow interval also fires — the self-rescheduling timer persists.
  reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(SLOW_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)
})

test('a launch/activity resets the cadence back to fast (#672)', async () => {
  const { runningModule } = await loadRunningModule()
  await startMonitorHidden(runningModule)

  // Baseline: on the slow cadence nothing fires within a FAST interval.
  let reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBe(reads)

  // A non-scan publish (launch/exit/kill) is activity → pull back to FAST.
  await runningModule.publishRunningApps('launch')
  reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)
})

test('the window becoming visible resets the cadence back to fast (#672)', async () => {
  const { runningModule } = await loadRunningModule()
  await startMonitorHidden(runningModule)

  // Baseline: hidden + empty stays slow (no FAST-interval tick).
  let reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBe(reads)

  // Showing the window pulls the poll back to FAST.
  runningModule.setRunningAppsWindowVisible(true)
  reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)
})

test('tracked processes keep the poll fast even while hidden and idle (#672)', async () => {
  const { runningModule, stateModule } = await loadRunningModule()
  await startMonitorHidden(runningModule)

  // A tracked launched process is part of the backoff condition (state must be
  // empty to go slow). Keep it alive across the scan by having the tasklist read
  // still report its exe, so the prune does not clear it.
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['simhub.exe']),
    succeeded: true
  })
  stateModule.runningProcesses.set('launched', {
    process: {} as ChildProcess,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'iracing',
    isGame: false
  })

  // Drain the pending SLOW interval so the cadence is recomputed with the
  // tracked process present — no launch activity, still hidden.
  await vi.advanceTimersByTimeAsync(SLOW_SCAN_MS)

  // The recomputed cadence is FAST: a scan now fires within a FAST interval.
  const reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)
})

test('an armed watcher keeps the poll at the fast cadence (#987)', async () => {
  const { runningModule } = await loadRunningModule()
  const webContents = await startMonitorHidden(runningModule)
  monitorStops.push(() => runningModule.unsubscribeRunningApps(webContents as never))
  const launchState = await import('../../src/main/processes/launchState')

  // Control: hidden and idle, the poll has backed off.
  let reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBe(reads)

  // A watcher waiting for a race sees it only through these scans.
  launchState.setWatcherState('ac', { origin: 'launch', phase: 'waiting' })
  // Drain the pending SLOW interval so the cadence is recomputed with it armed.
  await vi.advanceTimersByTimeAsync(SLOW_SCAN_MS)

  reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)
})

// --- Taskbar-minimize backoff gap + related residuals (#708) ---

test('the bootstrap read seeds the cadence count, so an already-running adopted app schedules fast on the very first tick (#708)', async () => {
  // Previously subscribeRunningApps started the monitor BEFORE its own
  // bootstrap getRunningApps() read updated lastPublishedRunningAppsCount, so
  // the FIRST scheduled scan used a stale (often 0) count and scheduled SLOW
  // for one tick even though an adopted game was already running at
  // subscribe time. Unlike the "keeps the poll fast" test below (which drains
  // a full SLOW interval before asserting), this checks the very first
  // scheduled tick, which is exactly where the stale-count bug lived.
  const { runningModule } = await loadRunningModule({
    profiles: { iracing: {} },
    gamePaths: { iracing: 'C:/Games/iRacingSim64DX11.exe' },
    trackablePaths: ['C:/Games/iRacingSim64DX11.exe']
  })
  vi.useFakeTimers()
  vi.setSystemTime(CLOCK_START_MS)
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['iracingsim64dx11.exe']),
    succeeded: true
  })
  runningModule.setRunningAppsWindowVisible(false)
  const webContents = createMockWebContents()
  await runningModule.subscribeRunningApps(webContents as never)

  // No draining: the first scheduled scan alone must already be FAST.
  const readsAfterSubscribe = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(readsAfterSubscribe)
})

test('a forward wall-clock jump does not prematurely end the post-activity fast window (#708)', async () => {
  // The post-activity FAST window is keyed off a monotonic clock
  // (performance.now()) rather than Date.now(), specifically so a wall-clock
  // correction (NTP sync, VM host suspend/resume) cannot collapse it early.
  // Force a large forward Date jump right after activity and verify the poll
  // still runs FAST across two more ticks afterward — a Date.now()-keyed
  // window would see the jump as "30s+ have passed" on the very next
  // reschedule and fall back to SLOW.
  const { runningModule } = await loadRunningModule()
  await startMonitorHidden(runningModule)

  await runningModule.publishRunningApps('launch')

  // NTP-style forward correction: hours ahead of where the activity was stamped.
  vi.setSystemTime(CLOCK_START_MS + 60 * 60 * 1000)

  // Tick 1: already scheduled FAST before the jump, fires regardless.
  let reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)

  // Tick 2: this is the reschedule that would observe the jumped wall clock.
  // On the monotonic clock, only ~2 FAST intervals of real time have passed,
  // so it stays FAST.
  reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)
})

test('an externally-adopted app keeps the poll fast even with empty maps (#672)', async () => {
  // A configured game started OUTSIDE SimLauncher is adopted and surfaced via
  // the scan, but never populates runningProcesses/unclosedProcesses. Keying the
  // cadence only on those maps would let an adopted external session poll at the
  // SLOW 12s cadence for its whole duration (Codex review) — the published count
  // must hold it FAST.
  const { runningModule } = await loadRunningModule({
    profiles: { iracing: {} },
    gamePaths: { iracing: 'C:/Games/iRacingSim64DX11.exe' },
    trackablePaths: ['C:/Games/iRacingSim64DX11.exe']
  })
  vi.useFakeTimers()
  vi.setSystemTime(CLOCK_START_MS)
  // The game's exe is running externally (adopted); the launcher-owned maps stay empty.
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['iracingsim64dx11.exe']),
    succeeded: true
  })
  runningModule.setRunningAppsWindowVisible(false)
  const webContents = createMockWebContents()
  await runningModule.subscribeRunningApps(webContents as never)

  // Drain the initial SLOW interval so a scan runs and publishes the adopted app
  // (published count > 0) and the cadence recomputes.
  await vi.advanceTimersByTimeAsync(SLOW_SCAN_MS)

  // Despite hidden + empty maps, the published count now holds it FAST: a scan
  // fires within a FAST interval (on the old maps-only condition it stayed SLOW).
  const reads = readRunningProcessNamesMock.mock.calls.length
  await vi.advanceTimersByTimeAsync(FAST_SCAN_MS)
  expect(readRunningProcessNamesMock.mock.calls.length).toBeGreaterThan(reads)
})

// Proves the loader's profile resolution actually reaches the rule, rather than
// leaving the fixture inert (CodeRabbit on #834). Before the mock was fixed
// both of these passed identically, because every profile read as tracked.
//
// Paired deliberately: the tracking-off half alone would pass on a harness that
// surfaces nothing for any reason, so the tracking-on half is what proves the
// fixture is otherwise live.
test('tracking off prunes the seeded state and surfaces nothing (#591)', async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    profiles: {
      iracing: {
        activeProfileId: 'quiet',
        profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
      }
    }
  })
  seedState(stateModule)
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['simhub.exe', 'crewchief.exe']),
    succeeded: true
  })

  const apps = await runningModule.getRunningApps()

  expect(stateModule.runningProcesses.size).toBe(0)
  expect(stateModule.unclosedProcesses.size).toBe(0)
  expect(apps).toEqual([])
})

test('the same fixture with tracking on keeps both entries (#591)', async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    profiles: {
      iracing: {
        activeProfileId: 'loud',
        profiles: [{ id: 'loud', name: 'Loud' }]
      }
    }
  })
  seedState(stateModule)
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['simhub.exe', 'crewchief.exe']),
    succeeded: true
  })

  const apps = await runningModule.getRunningApps()

  expect(stateModule.runningProcesses.size).toBe(1)
  expect(apps.map((app) => app.path).sort()).toEqual([
    'C:/Tools/CrewChief.exe',
    'C:/Tools/SimHub.exe'
  ])
})

// The reconcile has to happen at CALL time, not inside the publish's promise
// chain (CodeRabbit on #834). `save-profile` writes the store and then calls
// this synchronously, so anything reading `runningProcesses` before the publish
// settles - `killLaunchedApps` on a tray click - would otherwise still find the
// entries the user just opted out of, for one tasklist read.
//
// Deliberately NOT awaited before the assertion. Awaiting would pass either
// way and prove nothing.
test('a config publish reconciles before it returns, not after (#591)', async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    profiles: {
      iracing: {
        activeProfileId: 'quiet',
        profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
      }
    }
  })
  seedState(stateModule)
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['simhub.exe', 'crewchief.exe']),
    succeeded: true
  })
  expect(stateModule.runningProcesses.size).toBe(1)

  const pending = runningModule.publishRunningApps('config')

  expect(stateModule.runningProcesses.size).toBe(0)
  await pending
})

// Running the reconcile synchronously moved it onto the CALLER's stack, so a
// throw in it would now fail `save-profile` itself, where the same throw inside
// the promise chain was contained by the caller's `.catch`. Reconciling a view
// of running apps must never take down a settings write.
//
// Asserting the log rather than only the absence of a throw: swallowing IS the
// point of the catch, so the log line is the only evidence it happened, and a
// silent swallow is the failure mode worth catching.
test('a throwing reconcile does not fail the caller (#591)', async () => {
  const opts = {} as { profiles?: Record<string, unknown> }
  Object.defineProperty(opts, 'profiles', {
    get() {
      throw new Error('store unavailable')
    }
  })
  const { runningModule } = await loadRunningModule(opts)
  readRunningProcessNamesMock.mockResolvedValue({ processNames: new Set(), succeeded: true })
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

  try {
    expect(() => runningModule.publishRunningApps('config')).not.toThrow()
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to reconcile untracked games before publishing:',
      expect.any(Error)
    )
  } finally {
    consoleError.mockRestore()
  }
})

// #794 acceptance, and it pins a DECISION rather than a fix: when the game's
// configured exe no longer resolves, its companions stay unsurfaced. Adoption
// runs `isValidExePath` on the game path (`running.ts` in
// `getExternallyAdoptableGameKeys`), so a broken path keeps the key out of
// `adoptedOrLaunchedGameKeys` and `getTrackedRunningApps` skips the whole
// profile at its first gate.
//
// Surfacing them instead was considered and rejected on the issue: the
// membership test would be intent-blind (a companion that autostarts with
// Windows would light up every profile configuring it), and it would hold the
// FAST poll open indefinitely, reversing #672. The row explains itself with a
// badge instead. #851 is what gives these companions back, through remembered
// ownership rather than inference, so this test exists to make sure that lands
// deliberately rather than as a side effect.
//
// Reachable without any config edit: a game on a share or an external drive
// that drops fails `existsSync` while its process is still very much alive.
//
// Mutation-checked, and the answer was not the obvious one: deleting the
// `isValidExePath` guard in the ADOPTION loop leaves this green, because the
// guard in the loop that builds `gameExeOwners` has already kept the key out of
// the map, so `owners?.size === 1` is false anyway. Both have to go for this to
// turn red. Worth knowing before anyone "simplifies" one of them away and reads
// the still-green suite as permission.
test('a game path that no longer resolves leaves its companions unsurfaced (#794)', async () => {
  const { runningModule } = await loadRunningModule({
    profiles: { iracing: {} },
    gamePaths: { iracing: 'C:/Games/iRacingUI.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    trackablePaths: ['C:/Tools/SimHub.exe'],
    missingPaths: ['C:/Games/iRacingUI.exe']
  })
  // The game AND the companion are both running. Only the config path is broken.
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'simhub.exe']),
    succeeded: true
  })

  const apps = await runningModule.getRunningApps()

  expect(apps).toEqual([])
})

// The control for the test above, and it is the whole reason that one means
// anything: same fixture, same running processes, only the path resolves. If
// this ever stops surfacing SimHub, the test above is passing because adoption
// broke for some unrelated reason rather than because of the path check.
test('the same fixture with a resolvable game path does surface them (#794)', async () => {
  const { runningModule } = await loadRunningModule({
    profiles: { iracing: {} },
    gamePaths: { iracing: 'C:/Games/iRacingUI.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    trackablePaths: ['C:/Tools/SimHub.exe'],
    missingPaths: []
  })
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'simhub.exe']),
    succeeded: true
  })

  const apps = await runningModule.getRunningApps()

  expect(apps.map((app) => app.path)).toContain('C:/Tools/SimHub.exe')
})

// --- #961: the stub-game warning must CLEAR on recovery, not just hide ---
//
// `processNameMismatchWarnings` entries were only ever filtered out of the
// published list while `isPathRunning(entry.path)` was true, never deleted
// (running.ts pre-#961). The moment the game closes again, the filter stops
// applying and the same warning comes back, at the exact instant SimLauncher
// just finished proving it tracks the game fine. Measured on RaceRoom and
// reproduced automatically on 1.2.3-beta.0 (issue #961, repro 3).

function seedStubWarning(
  stateModule: Awaited<ReturnType<typeof loadRunningModule>>['stateModule'],
  overrides: Partial<ProcessNameMismatchWarningEntry> = {}
) {
  stateModule.processNameMismatchWarnings.set('c:\\games\\stublauncher.exe', {
    path: 'C:/Games/StubLauncher.exe',
    name: 'StubLauncher.exe',
    gameKey: 'ac',
    isGame: true,
    warning:
      'StubLauncher.exe exited shortly after launch. SimLauncher can no longer detect when you close it.',
    ...overrides
  })
}

test('the stub warning clears once the path is observed running, and stays clear once it closes (#961)', async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' }
  })
  seedStubWarning(stateModule)

  // Steam (or the user) gets the exe running again at the SAME configured
  // path. That is positive evidence tracking is restored, so the entry must
  // be deleted outright, not merely hidden for this one tick.
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['stublauncher.exe']),
    succeeded: true
  })
  const whileRunning = await runningModule.getRunningApps()
  expect(whileRunning.some((app) => 'warning' in app)).toBe(false)
  expect(stateModule.processNameMismatchWarnings.size).toBe(0)

  // The game closes. On origin/main this is the precise moment the amber ring
  // came back, because the old code only ever filtered the entry out while
  // running and nothing had ever deleted it. With it actually deleted above,
  // there is nothing left to resurrect.
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(),
    succeeded: true
  })
  const afterClose = await runningModule.getRunningApps()
  expect(afterClose.some((app) => 'warning' in app)).toBe(false)
  expect(stateModule.processNameMismatchWarnings.size).toBe(0)
})

// The issue body's own suggested fix, `if (isPathRunning(entry.path)) delete`,
// reads `unknown` as "running" (that fold is correct everywhere else
// `isPathRunning` is used, see pathResolution.ts). Applied to the delete here
// it would clear a warning that is still true: a same-named process exists
// but the poll could not confirm it sits at the configured path, which is not
// evidence the ORIGINAL exe came back. This entry must survive.
test('a same-named process at an unresolved path keeps the stub warning, not clears it (#961)', async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' }
  })
  seedStubWarning(stateModule)

  unknownPaths.add('C:/Games/StubLauncher.exe')
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['stublauncher.exe']),
    succeeded: true
  })

  await runningModule.getRunningApps()

  expect(stateModule.processNameMismatchWarnings.size).toBe(1)
})

// A handed-off entry (#978) is hidden rather than deleted specifically so the
// game stays counted as launched while only the secondary is visible proof of
// life (running.ts's `launchedGameKeys`, the #978 pass's own comment). An
// EARLIER version of this fix deleted it outright the instant the configured
// path was merely observed running, ahead of this bookkeeping, which breaks
// the moment that observation does not hold: the default launch order starts
// utilities after the game, so the stub's own path can resolve as 'running'
// for one tick on nothing more than stale pid-cache timing, and deleting on
// that would drop the row to idle on the very next tick once the flicker
// stopped, with nothing left to say the game was ever handed off (Codex P2 on
// #961 round 2). The direct "the original path is back" signal still wins
// over the secondary's own handoff bookkeeping, but only once it is NOT
// handed off any more; while it is, this is the #978 pass's call, same as a
// plain secondary-still-running tick.
test('a handed-off entry survives its own path flickering back, and deletes once the secondary exits (#961/#978)', async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['GameStandIn.exe'] }]
      }
    },
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' },
    trackablePaths: ['C:/Games/StubLauncher.exe', 'GameStandIn.exe']
  })
  seedStubWarning(stateModule, { handedOffTo: 'GameStandIn.exe', namesRunningAtLaunch: new Set() })

  // The configured path flickers back on while the handed-off secondary is
  // STILL running too. The entry must not be deleted here: it is still what
  // keeps the game counted as launched, and the flicker is not guaranteed to
  // hold on the next tick.
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['stublauncher.exe', 'gamestandin.exe']),
    succeeded: true
  })
  const whileBothRunning = await runningModule.getRunningApps()
  expect(stateModule.processNameMismatchWarnings.size).toBe(1)
  expect(whileBothRunning.some((app) => 'warning' in app)).toBe(false)

  // The flicker ends; only the handed-off secondary is left running, exactly
  // the ordinary #978 case. The game must still read as running.
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['gamestandin.exe']),
    succeeded: true
  })
  const afterFlicker = await runningModule.getRunningApps()
  expect(stateModule.processNameMismatchWarnings.size).toBe(1)
  expect(afterFlicker).toEqual([
    expect.objectContaining({ path: 'GameStandIn.exe', gameKey: 'ac', tracked: true })
  ])

  // The secondary itself exits: the game really is gone this time, and #978
  // deletes the entry rather than leaving it to resurrect.
  readRunningProcessNamesMock.mockResolvedValue({ processNames: new Set(), succeeded: true })
  const afterExit = await runningModule.getRunningApps()
  expect(stateModule.processNameMismatchWarnings.size).toBe(0)
  expect(afterExit).toEqual([])
})

// The real `resolveTrackedPathStates` awaits `findProcessesByName`'s
// PowerShell enumeration whenever an unfamiliar pid turns up under a wanted
// name, which on a real machine runs for seconds. spawn.ts's exit handler
// stores a warning SYNCHRONOUSLY, so it can land during that await, after
// this tick already sampled `pathStates` with the stub still alive. Without
// the identity guard, the forEach below would see the brand-new entry and
// read this tick's stale `pathStates.get(entry.path) === 'running'` as
// evidence it is back, deleting the warning in the very tick that created it
// (Codex P1 on #961 round 2).
test('a warning stored while an in-flight poll is still resolving paths survives (#961)', async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' }
  })
  duringResolve.push(() => seedStubWarning(stateModule))
  readRunningProcessNamesMock.mockResolvedValueOnce({
    processNames: new Set(['stublauncher.exe']),
    succeeded: true
  })
  await runningModule.getRunningApps()

  // The next poll's fresh snapshot: the stub is gone, nothing came back. The
  // genuine warning must be on screen.
  readRunningProcessNamesMock.mockResolvedValue({ processNames: new Set(), succeeded: true })
  const after = await runningModule.getRunningApps()
  expect(stateModule.processNameMismatchWarnings.size).toBe(1)
  expect(after.some((app) => 'warning' in app)).toBe(true)
})

// The #961 delete sits ahead of the game-only `pathsEqual` scoping (see
// running.ts) so a companion's own re-exec warning clears on positive
// evidence the same way a game's does, rather than only ever being hidden
// while running and resurrecting the moment it closes again, i.e. the exact
// bug #961 was filed about, left in place for every companion.
test("a companion's own re-exec warning clears on positive evidence, the same as a game's (#961)", async () => {
  const { runningModule, stateModule } = await loadRunningModule({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' }
  })
  stateModule.processNameMismatchWarnings.set('c:\\tools\\companion.exe', {
    path: 'C:/Tools/Companion.exe',
    name: 'Companion.exe',
    gameKey: 'ac',
    isGame: false,
    warning: 'Companion.exe exited shortly after launch.'
  })
  readRunningProcessNamesMock.mockResolvedValue({
    processNames: new Set(['companion.exe']),
    succeeded: true
  })
  await runningModule.getRunningApps()
  expect(stateModule.processNameMismatchWarnings.size).toBe(0)

  readRunningProcessNamesMock.mockResolvedValue({ processNames: new Set(), succeeded: true })
  const after = await runningModule.getRunningApps()
  expect(after.some((app) => 'warning' in app)).toBe(false)
})
