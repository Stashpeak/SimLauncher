import path from 'path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// #204 auto-close. Every test drives `observeProcessScan` directly with a raw
// tasklist result, which is the whole point of the design: the detector never
// sees the derived RunningApp[] list, because a failed read empties that list
// without meaning anything stopped.

const readRunningProcessNamesMock = vi.fn()
const invalidateProcessNameCacheMock = vi.fn()
const killLaunchedAppsMock = vi.fn(async () => ({ success: true, closedCount: 1, failures: [] }))
const killProfileAppsMock = vi.fn(async () => ({ success: true, closedCount: 1, failures: [] }))

const ARMED = { closeAppsOnGameExit: true }

interface TestUtility {
  id: string
  path: string
  startWhen?: 'gameRunning'
}

// Game keys with a launch sequence in flight, mirroring activeLaunchControllers.
const launchingGames = new Set<string>()
// The real map lives in state.ts so registerActiveLaunch can clear it.
const seenRunning = new Map<string, { since: number; exeNames: ReadonlySet<string> }>()
// The same for the game's own process, the evidence of #987's second track.
const gameProcessSeen = new Map<string, { since: number; exeNames: ReadonlySet<string> }>()
const launchGenerations = new Map<string, number>()
// perf_hooks is NOT driven by vitest fake timers, so the monotonic clock is
// mocked and advanced through one helper alongside the timers. Two clocks moved
// separately would drift, and a drifting clock makes these tests lie.
let monotonicNow = 0

async function advance(ms: number): Promise<void> {
  monotonicNow += ms
  await vi.advanceTimersByTimeAsync(ms)
}

// Mirrors registerActiveLaunch: registering a launch bumps the generation and
// drops the previous session's evidence, both synchronously. The game watcher's
// short launch bumps the generation and keeps the evidence (#987).
function startLaunch(gameKey: string, origin: 'user' | 'watcher' = 'user'): void {
  launchingGames.add(gameKey)
  launchGenerations.set(gameKey, (launchGenerations.get(gameKey) ?? 0) + 1)
  if (origin === 'user') {
    seenRunning.delete(gameKey)
    gameProcessSeen.delete(gameKey)
  }
}

function endLaunch(gameKey: string): void {
  launchingGames.delete(gameKey)
}

async function loadAutoCloseModule(opts?: {
  profiles?: Record<string, unknown>
  gamePaths?: Record<string, string>
}) {
  // utils.isValidExePath checks fs.existsSync; pretend every .exe exists so the
  // armed check does not depend on the host filesystem.
  //
  // Except exactly what a bare image name resolves to: isValidExePath resolves
  // its input first, so `name.exe` arrives here as `<cwd>/name.exe`, and a mock
  // that said yes would let the #929 tests pass an existence check a bare name
  // can never pass for real. Judged as "resolving the basename alone lands on
  // the same path", not as "anything under the CWD": on a POSIX host
  // `path.resolve('C:/Games/acs.exe')` is under the CWD too, and the wider rule
  // rejected AC_GAME_PATHS there (CodeRabbit on #931).
  vi.doMock('perf_hooks', () => ({ performance: { now: () => monotonicNow } }))

  vi.doMock('fs', () => ({
    default: {
      existsSync: (filePath: unknown) =>
        typeof filePath === 'string' &&
        /\.exe$/i.test(filePath) &&
        path.resolve(path.basename(filePath)) !== filePath
    }
  }))

  const tasklistMock = {
    readRunningProcessNames: readRunningProcessNamesMock,
    invalidateProcessNameCache: invalidateProcessNameCacheMock
  }
  vi.doMock('./tasklist', () => tasklistMock)
  vi.doMock('/src/main/processes/tasklist.ts', () => tasklistMock)
  vi.doMock('../../src/main/processes/tasklist', () => tasklistMock)
  vi.doMock('../../src/main/processes/tasklist.ts', () => tasklistMock)

  // Resolves from the profile as it is when called, like the real resolver, so
  // a test can tell a resolution taken at arming from one taken at the kill.
  // Fixtures list a profile's companions as `companions`, one image name each.
  const killMock = {
    killLaunchedApps: killLaunchedAppsMock,
    getProfileCompanionTargets: vi.fn((gameKey: string) => {
      const profile = (opts?.profiles ?? {})[gameKey] as { companions?: string[] } | undefined
      return new Map(
        (profile?.companions ?? []).map((name) => [
          `name:${name}`,
          { processName: name, appPath: name, scope: 'name', gameKeys: [gameKey] }
        ])
      )
    }),
    killProfileApps: killProfileAppsMock,
    getClosableLaunchedAppGameKeys: vi.fn(() => new Set<string>()),
    pruneUnclosedProcesses: vi.fn()
  }
  vi.doMock('./kill', () => killMock)
  vi.doMock('/src/main/processes/kill.ts', () => killMock)
  vi.doMock('../../src/main/processes/kill', () => killMock)
  vi.doMock('../../src/main/processes/kill.ts', () => killMock)

  // Only initAutoClose touches running.ts, and these tests call the observer
  // directly, so the registration seam is stubbed rather than exercised here.
  const runningMock = { registerProcessScanObserver: vi.fn() }
  vi.doMock('./running', () => runningMock)
  vi.doMock('/src/main/processes/running.ts', () => runningMock)
  vi.doMock('../../src/main/processes/running', () => runningMock)
  vi.doMock('../../src/main/processes/running.ts', () => runningMock)

  const stateMock = {
    // Read live rather than captured, so a test can start a launch part-way
    // through a scenario the way the real registry would.
    isLaunchActiveForGame: (gameKey: string) => launchingGames.has(gameKey),
    getLaunchGeneration: (gameKey: string) => launchGenerations.get(gameKey) ?? 0,
    gamesSeenRunning: seenRunning,
    gameProcessSeenRunning: gameProcessSeen
  }
  vi.doMock('./state', () => stateMock)
  vi.doMock('/src/main/processes/state.ts', () => stateMock)
  vi.doMock('../../src/main/processes/state', () => stateMock)
  vi.doMock('../../src/main/processes/state.ts', () => stateMock)

  const profilesMock = {
    getStoredProfiles: vi.fn(() => opts?.profiles ?? {}),
    // Tests pass a flat profile per game key; profile-set resolution is
    // profiles.ts' concern and has its own suite.
    getActiveStoredProfile: vi.fn((entry: unknown) => entry),
    getActiveProfileForGame: vi.fn((gameKey: string) => (opts?.profiles ?? {})[gameKey] as unknown),
    // The real predicate, not a stub: these tests drive `trackingEnabled`
    // through their fixtures, so stubbing it would decide the answer here
    // instead of exercising it.
    isProcessTrackingEnabled: (profile: { trackingEnabled?: boolean } | undefined) =>
      profile?.trackingEnabled !== false,
    // Fixtures give a utility its path directly, so these two only sort them
    // into the groups. The real ones have their own suite.
    hasGameRunningUtilities: (profile: { utilities?: TestUtility[] }) =>
      (profile.utilities ?? []).some((utility) => utility.startWhen === 'gameRunning'),
    buildActiveProfileLaunchEntries: (gameKey: string, phase?: 'launch' | 'gameRunning') => {
      const profile = (opts?.profiles ?? {})[gameKey] as { utilities?: TestUtility[] } | undefined
      const game = { id: gameKey, path: opts?.gamePaths?.[gameKey] ?? '', startWhen: undefined }
      return [game, ...(profile?.utilities ?? [])]
        .filter((entry) => !phase || (entry.startWhen ?? 'launch') === phase)
        .map(({ id, path: appPath }) => ({ key: id, path: appPath }))
    }
  }
  vi.doMock('../profiles', () => profilesMock)
  vi.doMock('/src/main/profiles.ts', () => profilesMock)
  vi.doMock('../../src/main/profiles', () => profilesMock)
  vi.doMock('../../src/main/profiles.ts', () => profilesMock)

  const storeMock = {
    getStoredStringRecord: vi.fn((key: string) =>
      key === 'gamePaths' ? (opts?.gamePaths ?? {}) : {}
    )
  }
  vi.doMock('../store', () => storeMock)
  vi.doMock('/src/main/store.ts', () => storeMock)
  vi.doMock('../../src/main/store', () => storeMock)
  vi.doMock('../../src/main/store.ts', () => storeMock)

  const errorLogMock = { writeAppErrorLog: vi.fn(), writeMainErrorLog: vi.fn() }
  vi.doMock('../errorLog', () => errorLogMock)
  vi.doMock('/src/main/errorLog.ts', () => errorLogMock)
  vi.doMock('../../src/main/errorLog', () => errorLogMock)
  vi.doMock('../../src/main/errorLog.ts', () => errorLogMock)

  return import('../../src/main/processes/autoClose')
}

// What an auto-close asks for: the companions resolved at arming, and that the
// close knows nobody clicked it, which is what makes it leave another live
// game's apps alone (#878).
const AUTOMATIC_CLOSE = { companionTargets: expect.any(Map), automatic: true }

// The default world: one armed game whose exe is running.
const AC_PROFILES = { ac: { ...ARMED } }
const AC_GAME_PATHS = { ac: 'C:/Games/acs.exe' }
const RUNNING = { processNames: new Set(['acs.exe']), succeeded: true }
const GONE = { processNames: new Set<string>(), succeeded: true }
const READ_FAILED = { processNames: new Set<string>(), succeeded: false }

beforeEach(() => {
  vi.useFakeTimers()
  launchingGames.clear()
  seenRunning.clear()
  gameProcessSeen.clear()
  launchGenerations.clear()
  monotonicNow = 0
  readRunningProcessNamesMock.mockReset()
  invalidateProcessNameCacheMock.mockReset()
  killLaunchedAppsMock.mockClear()
  killProfileAppsMock.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.resetModules()
  vi.doUnmock('fs')
  vi.doUnmock('perf_hooks')
})

test('a profile that never opted in is not closed, however the game exits (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: { ac: {} },
    gamePaths: AC_GAME_PATHS
  })
  // Required, not decoration: without it the final read resolves undefined and
  // the close throws on destructuring, so the assertion below would hold for a
  // reason that has nothing to do with the toggle being off.
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('an armed game closes its companions once the grace window elapses (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)

  // One millisecond short of the window: still nothing, the whole point being
  // that companions get time to finish their end-of-session work.
  await advance(AUTO_CLOSE_GRACE_MS - 1)
  expect(killLaunchedAppsMock).not.toHaveBeenCalled()

  await advance(1)
  expect(killLaunchedAppsMock).toHaveBeenCalledWith('ac', AUTOMATIC_CLOSE)
  // The confirming read must not be served from the 500ms cache, or the check
  // adjacent to the kill is not actually fresh.
  expect(invalidateProcessNameCacheMock).toHaveBeenCalled()
})

// The landmine. On a failed read processNames is empty, so anything treating it
// as an observation reads one failed tasklist as every game exiting at once.
test('a failed tasklist read is not an exit (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(READ_FAILED)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('a game that is back before the window elapses is not closed (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS / 2)
  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// Distinct from the test above: here no scan ever saw it come back, so only the
// final read can catch it. This is what makes the recheck load-bearing rather
// than decorative.
test('a game found running by the final recheck is not closed (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(RUNNING)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('a failed read at the end of the window aborts the close (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(READ_FAILED)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// A skip, not an opt-out (CodeRabbit on #826). Arming consumes the evidence
// that the game was running, so unless the aborted close puts it back, one
// badly-timed tasklist failure disables auto-close for the rest of the session.
test('a close aborted by a failed read can still arm again afterwards (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(READ_FAILED)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)
  expect(killLaunchedAppsMock).not.toHaveBeenCalled()

  // tasklist recovers, and the game is still gone.
  readRunningProcessNamesMock.mockResolvedValue(GONE)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).toHaveBeenCalledWith('ac', AUTOMATIC_CLOSE)
})

// The permission check has to be as adjacent to the kill as the presence check
// is. These two pin the far side of that I/O boundary (CodeRabbit on #826).
test('disarming while the final read is in flight aborts the close (#204)', async () => {
  const profiles: Record<string, Record<string, unknown>> = { ac: { ...ARMED } }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockImplementation(async () => {
    profiles.ac.closeAppsOnGameExit = false
    return GONE
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// A path changed inside the window used to cancel the close outright. Since
// decision 8 (#874) the final read looks for the new name as well as the
// session's, so a game running under it still stops the close, and a change
// that finds nothing running does not undo the exit that armed it.
test('repointing the game path during the final read to an exe that is running aborts the close (#874)', async () => {
  const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths
  })
  readRunningProcessNamesMock.mockImplementation(async () => {
    gamePaths.ac = 'C:/Games/other.exe'
    return { processNames: new Set(['other.exe']), succeeded: true }
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('repointing the game path during the final read to an exe that is not running still closes (#874)', async () => {
  const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths
  })
  readRunningProcessNamesMock.mockImplementation(async () => {
    gamePaths.ac = 'C:/Games/other.exe'
    return GONE
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
})

// An in-flight launch looks exactly like an exit: with the game set to start
// after its utilities, and up to 30s of launch delay between entries, its exe
// is legitimately absent for longer than the whole grace window. Firing there
// would abort the launch in killLaunchedApps' prologue and close the companions
// it had just started (Codex on #826).
test('a launch starting inside the window cancels the pending close (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)

  // The user has had enough of waiting and starts the profile again. The game
  // itself has not appeared yet, so the scan still sees nothing.
  startLaunch('ac')
  await advance(AUTO_CLOSE_GRACE_MS / 3)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The case only the observer's guard can catch: the launch is over by the time
// the timer fires, so the check next to the kill sees no active launch, and the
// game never appeared so the presence check sees nothing either. Without the
// cancel, a launch that failed to start its game takes out the utilities the
// user just watched start.
test('a launch that ends without the game appearing still cancels the close (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)

  startLaunch('ac')
  await advance(1000)
  observeProcessScan(GONE)
  // The sequence gives up (a broken game path, an aborted launch) long before
  // the window would have elapsed.
  endLaunch('ac')
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The gap the cancel alone could not close: the launch begins before any
// absence scan has consumed the previous session's evidence, so cancelling the
// timer leaves that evidence armed for later. A profile whose game does not
// launch (launchAutomatically off, or a failed spawn) then never overwrites it,
// and the first post-launch scan closes what the launch just started.
test('a launch supersedes the previous session rather than deferring it (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  // Seen running, then the launch starts before any scan observes the exit.
  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  startLaunch('ac')
  observeProcessScan(GONE)

  // The sequence starts the utilities but never the game, and finishes.
  endLaunch('ac')
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The ordering the observer's own guard cannot cover (Codex on #826).
// `publishRunningApps('launch')` is fire-and-forget, observers only run after
// that publish's tasklist await, and a companion-only or failed sequence can
// finish and unregister before the read resolves. So NO scan lands while the
// launch is active, and the guard that depends on one never fires. Clearing at
// registration is what makes this safe.
test('a launch no scan ever observes still supersedes the session (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  // A utilities-only profile: registers, starts its companions, unregisters,
  // all inside one tasklist read.
  startLaunch('ac')
  endLaunch('ac')

  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The #674 collision class. Watching is by name, so one process satisfies both
// profiles: both record evidence, its exit arms two timers, and a profile the
// user never played has its companions closed. getExternallyAdoptableGameKeys
// already refuses to adopt on this same ambiguity.
test('two configured games sharing an exe name never arm (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: { ac: { ...ARMED }, ams2: { ...ARMED } },
    gamePaths: { ac: 'C:/Games/acs.exe', ams2: 'D:/OtherInstall/acs.exe' }
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The mirror image of the arming-side hole, on the firing side (CodeRabbit on
// #826). "Is a launch active" is sampled at one instant, so a companion-only
// sequence that registers AND unregisters inside the confirming read is
// invisible to it: absent before, absent after, yet it started the very
// companions this close is about to kill. Only a counter survives that.
test('a launch that begins and ends inside the confirming read aborts the close (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockImplementation(async () => {
    startLaunch('ac')
    endLaunch('ac')
    return GONE
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('a failed read does not resurrect evidence a launch has superseded (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockImplementation(async () => {
    startLaunch('ac')
    endLaunch('ac')
    return READ_FAILED
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)
  expect(killLaunchedAppsMock).not.toHaveBeenCalled()

  // The failed-read path puts the seen-marker back so a transient failure is a
  // skip rather than an opt-out, but the launch cleared it on purpose. Putting
  // it back regardless would hand the previous session's evidence to this scan.
  readRunningProcessNamesMock.mockResolvedValue(GONE)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The residual half of the ownership check (Codex on #826): comparing each
// watched set against the other profiles' PRIMARY exes left secondary-to-
// secondary collisions open, and a secondary is matched by name exactly like a
// primary.
test('two profiles sharing a secondary exe name never arm (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: {
      ac: { ...ARMED, trackedProcessPaths: ['C:/Shared/session.exe'] },
      ams2: { ...ARMED, trackedProcessPaths: ['D:/Other/session.exe'] }
    },
    // Distinct primaries, so the earlier primary-only check passes both.
    gamePaths: { ac: 'C:/Games/acs.exe', ams2: 'D:/Games/AMS2.exe' }
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan({ processNames: new Set(['session.exe']), succeeded: true })
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('a launch starting during the final read aborts the close (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  // No scan gets a chance to notice: the launch begins while the confirming
  // read is in flight, which is why that check sits last.
  readRunningProcessNamesMock.mockImplementation(async () => {
    startLaunch('ac')
    return GONE
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// Two profiles for the same game necessarily share the game exe, so the
// watched-name comparison cannot see a switch between them. Without the profile
// id the timer would close the incoming profile's companions on the strength of
// the outgoing profile's exit (Codex on #826).
test('switching the active profile inside the window aborts the close (#204)', async () => {
  const profiles: Record<string, Record<string, unknown>> = {
    ac: { ...ARMED, id: 'practice' }
  }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)

  // Same game, same exe, different profile now active.
  profiles.ac.id = 'race'
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The launcher-stub repair path, and the reason the refusal below is
// conditional (Codex on #826). Refusing forever would mean Steam/EA-launched
// games can never use this feature, while the warning we show tells the user
// exactly how to give us a signal that is not lying.
const STUB_SECONDARY = 'C:/Games/acs_real.exe'
const STUB_PROFILES = { ac: { ...ARMED, trackedProcessPaths: [STUB_SECONDARY] } }
const REAL_RUNNING = { processNames: new Set(['acs_real.exe']), succeeded: true }

test('a stub-launched game arms once a secondary executable is configured (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: STUB_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  // The stub exe is long gone; the real game is what is running.
  observeProcessScan(REAL_RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).toHaveBeenCalledWith('ac', AUTOMATIC_CLOSE)
})

test('a secondary executable still running keeps the session open (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: STUB_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  // The stub exits, which is normal for a stub, while the game plays on.
  observeProcessScan({ processNames: new Set(['acs.exe', 'acs_real.exe']), succeeded: true })
  await advance(MIN_SESSION_MS)
  observeProcessScan(REAL_RUNNING)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// #929: the same repair path, with what the warning literally asks for: the
// image name off Task Manager, no directory. That is never a file on disk, so
// it has to be kept on shape rather than existence, or the instruction the app
// gives is one it then ignores.
const STUB_NAME_PROFILES = { ac: { ...ARMED, trackedProcessPaths: ['acs_real.exe'] } }

test('a stub-launched game arms on a bare secondary exe name (#929)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: STUB_NAME_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(REAL_RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).toHaveBeenCalledWith('ac', AUTOMATIC_CLOSE)
})

test('a bare secondary exe name still running keeps the session open (#929)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: STUB_NAME_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan({ processNames: new Set(['acs.exe', 'acs_real.exe']), succeeded: true })
  await advance(MIN_SESSION_MS)
  observeProcessScan(REAL_RUNNING)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('a secondary found running by the final recheck aborts the close (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: STUB_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(REAL_RUNNING)

  observeProcessScan(REAL_RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The launcher-stub rule, and the reason it replaced the mismatch-warning
// refusal rather than joining it (Codex on #826). A stub shows up under the
// configured game name, hands off to a differently-named child and exits within
// seconds. That disappearance is the session STARTING.
test('a game that only flickers is not treated as a session (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  // One millisecond short of counting as a session.
  await advance(MIN_SESSION_MS - 1)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The case the old refusal could never cover. `processNameMismatchWarnings` is
// written in one place, spawn.ts' child exit handler, so a game started from
// Steam never had one and its stub read as a whole session. Nothing in this
// test tells auto-close who started the game, which is the point.
test('a stub started outside SimLauncher is not treated as a session (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  // Caught by two scans, four seconds apart, then gone while the real game runs
  // on under a name we are not watching.
  observeProcessScan(RUNNING)
  await advance(2000)
  observeProcessScan(RUNNING)
  await advance(2000)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// The streak is what is measured, not the gap since the last scan: a game seen
// in scan after scan has been up the whole time.
test('a long session measured across many scans still closes (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  for (let elapsed = 0; elapsed <= MIN_SESSION_MS; elapsed += 2000) {
    observeProcessScan(RUNNING)
    await advance(2000)
  }
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).toHaveBeenCalledWith('ac', AUTOMATIC_CLOSE)
})

test('a profile with tracking turned off never arms (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: { ac: { ...ARMED, trackingEnabled: false } },
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('turning the toggle off inside the window cancels the pending close (#204)', async () => {
  const profiles: Record<string, Record<string, unknown>> = { ac: { ...ARMED } }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS / 2)

  // The user disarms it while the window is open. The next scan must take the
  // timer down rather than let a close the user just turned off go ahead.
  profiles.ac.closeAppsOnGameExit = false
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// A game that was never seen running cannot have exited. Without this the first
// scan of a session (or the first after the observer is re-registered) looks
// exactly like an exit.
// The same re-check, driven by the OTHER switch. The test above pins it for
// `closeAppsOnGameExit`; this one pins it for `trackingEnabled`, which reaches
// the same guard by a different field and is the switch #591 is about. Without
// it, `pendingAutoCloses` would be the one registry in this subsystem that
// survives the tracking toggle and then KILLS apps, rather than merely
// surfacing them.
test('turning tracking off inside the window cancels the pending close (#591)', async () => {
  const profiles: Record<string, Record<string, unknown>> = { ac: { ...ARMED } }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  // Armed while tracked, so the timer really is pending before the toggle.
  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS / 2)

  profiles.ac.trackingEnabled = false
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('a game absent from the very first scan is not treated as an exit (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS * 2)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('the window is armed once, not restarted by every scan that still finds it gone (#204)', async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  // Scans keep arriving every 2s while the window is open. If each one re-armed
  // the timer the close would be pushed out forever and never fire.
  for (let elapsed = 0; elapsed < AUTO_CLOSE_GRACE_MS; elapsed += 2000) {
    await advance(2000)
    observeProcessScan(GONE)
  }

  expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
})

// #874, decision 8: a session watches the names it started with plus whatever
// is configured now, and arms only when none of them is running. Measured on
// 1.3.0: repointing a running game's path armed a close within one scan and
// closed the companions 15 s later, while the game played on.
describe('a configuration change while the game runs (#874)', () => {
  test("repointing a running game's path does not arm a close", async () => {
    const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
    const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
      profiles: AC_PROFILES,
      gamePaths
    })
    readRunningProcessNamesMock.mockResolvedValue(RUNNING)

    observeProcessScan(RUNNING)
    await advance(MIN_SESSION_MS)
    gamePaths.ac = 'C:/Games/sleeper.exe'
    observeProcessScan(RUNNING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)
    observeProcessScan(RUNNING)

    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
  })

  test('after a repointed path, the session still closes when the game exits', async () => {
    const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
    const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
      profiles: AC_PROFILES,
      gamePaths
    })
    readRunningProcessNamesMock.mockResolvedValue(GONE)

    observeProcessScan(RUNNING)
    await advance(MIN_SESSION_MS)
    gamePaths.ac = 'C:/Games/sleeper.exe'
    observeProcessScan(RUNNING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()

    observeProcessScan(GONE)
    await advance(AUTO_CLOSE_GRACE_MS)

    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
  })

  test('a secondary removed after a launcher stub exits keeps the session open', async () => {
    const profiles: Record<string, Record<string, unknown>> = {
      ac: { ...ARMED, trackedProcessPaths: [STUB_SECONDARY] }
    }
    const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
      profiles,
      gamePaths: AC_GAME_PATHS
    })
    readRunningProcessNamesMock.mockResolvedValue(REAL_RUNNING)

    observeProcessScan({ processNames: new Set(['acs.exe', 'acs_real.exe']), succeeded: true })
    await advance(MIN_SESSION_MS)
    observeProcessScan(REAL_RUNNING)
    profiles.ac.trackedProcessPaths = []
    observeProcessScan(REAL_RUNNING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
  })

  // The two ways the active profile changes without a launch: a switch whose
  // diff is empty (a bare save) and deleting the active profile. Either way
  // the incoming profile watches other secondaries than the one the game runs
  // under.
  test.each([
    ['an empty-diff switch to a profile with other secondaries', 'race'],
    ['deleting the active profile', 'default']
  ])('%s keeps the session open', async (_case, incomingId) => {
    const profiles: Record<string, Record<string, unknown>> = {
      ac: { ...ARMED, id: 'practice', trackedProcessPaths: [STUB_SECONDARY] }
    }
    const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
      profiles,
      gamePaths: AC_GAME_PATHS
    })
    readRunningProcessNamesMock.mockResolvedValue(REAL_RUNNING)

    observeProcessScan(REAL_RUNNING)
    await advance(MIN_SESSION_MS)
    profiles.ac = { ...ARMED, id: incomingId, trackedProcessPaths: ['C:/Games/acs_vr.exe'] }
    observeProcessScan(REAL_RUNNING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
  })

  test('control: a secondary added mid-session counts at once', async () => {
    const profiles: Record<string, Record<string, unknown>> = { ac: { ...ARMED } }
    const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
      profiles,
      gamePaths: AC_GAME_PATHS
    })
    readRunningProcessNamesMock.mockResolvedValue(REAL_RUNNING)

    observeProcessScan(RUNNING)
    await advance(MIN_SESSION_MS)
    profiles.ac.trackedProcessPaths = [STUB_SECONDARY]
    observeProcessScan({ processNames: new Set(['acs.exe', 'acs_real.exe']), succeeded: true })
    observeProcessScan(REAL_RUNNING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
  })

  test('control: a save that changes nothing changes nothing', async () => {
    const profiles: Record<string, Record<string, unknown>> = { ac: { ...ARMED } }
    const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
    const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
      profiles,
      gamePaths
    })
    readRunningProcessNamesMock.mockResolvedValue(GONE)

    observeProcessScan(RUNNING)
    await advance(MIN_SESSION_MS)
    profiles.ac = { ...profiles.ac }
    gamePaths.ac = AC_GAME_PATHS.ac
    observeProcessScan(RUNNING)
    observeProcessScan(GONE)
    await advance(AUTO_CLOSE_GRACE_MS)

    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
  })

  // The final read restores the evidence when the game turns out to be back,
  // and it has to restore the session's names with it, or a path repointed in
  // the window leaves a session that can never arm again.
  test("evidence restored by the final read keeps the session's names", async () => {
    const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
    const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
      profiles: AC_PROFILES,
      gamePaths
    })
    readRunningProcessNamesMock.mockResolvedValueOnce(RUNNING).mockResolvedValue(GONE)

    observeProcessScan(RUNNING)
    await advance(MIN_SESSION_MS)
    observeProcessScan(GONE)
    gamePaths.ac = 'C:/Games/other.exe'
    // The final read finds the game back under its old name: not an exit.
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()

    observeProcessScan(RUNNING)
    observeProcessScan(GONE)
    await advance(AUTO_CLOSE_GRACE_MS)

    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
  })
})

// The restore after a final read that finds the game running used to have no
// supersession check, unlike the failed-read restore. A launch registered
// during that read then got the old session's clock back, and its own exit
// armed a close before MIN_SESSION_MS.
test("a launch during the final read does not inherit the ended session's clock (#874)", async () => {
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockImplementationOnce(async () => {
    startLaunch('ac')
    return RUNNING
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)
  endLaunch('ac')

  // The new session runs for a moment and exits: too short to be one.
  observeProcessScan(RUNNING)
  await advance(1000)
  readRunningProcessNamesMock.mockResolvedValue(GONE)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

test('a game back inside the window under a name only its session knew cancels the close (#874)', async () => {
  const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  gamePaths.ac = 'C:/Games/other.exe'
  observeProcessScan(RUNNING)
  observeProcessScan(GONE)
  // Back under the old name for a scan, then gone again before the timer.
  observeProcessScan(RUNNING)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// A launch that registers and ends between two scans leaves its game's pending
// close in place, doomed by the generation check. Its names must not seed the
// next session (CodeRabbit on #1133).
test('a pending close superseded by a launch lends its names to nothing (#874)', async () => {
  const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  gamePaths.ac = 'C:/Games/other.exe'
  observeProcessScan(RUNNING)
  observeProcessScan(GONE)
  startLaunch('ac')
  endLaunch('ac')

  // acs.exe is no longer this game's exe, and the new session never saw it.
  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// A scan can land while the final read is in flight. If the read then fails,
// the restore must keep the names that scan recorded, not replace them with
// the armed names plus whatever is configured by then (CodeRabbit on #1133).
test('a failed final read keeps names a scan recorded during it (#874)', async () => {
  const gamePaths: Record<string, string> = { ...AC_GAME_PATHS }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles: AC_PROFILES,
    gamePaths
  })
  const OTHER_RUNNING = { processNames: new Set(['other.exe']), succeeded: true }
  readRunningProcessNamesMock.mockImplementationOnce(async () => {
    gamePaths.ac = 'C:/Games/other.exe'
    observeProcessScan(OTHER_RUNNING)
    gamePaths.ac = AC_GAME_PATHS.ac
    return READ_FAILED
  })

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  await advance(AUTO_CLOSE_GRACE_MS)

  // The game runs as other.exe, a name the session recorded during the read.
  readRunningProcessNamesMock.mockResolvedValue(OTHER_RUNNING)
  observeProcessScan(OTHER_RUNNING)
  await advance(AUTO_CLOSE_GRACE_MS * 2)
  observeProcessScan(OTHER_RUNNING)

  expect(killLaunchedAppsMock).not.toHaveBeenCalled()
})

// #827, decision 8: the close acts on the companions resolved when it armed,
// not on the profile as edited inside the window. The kill side of the seam
// (the targets are used as given) is covered in processes.test.ts.
test('the close acts on the companions resolved when it armed (#827)', async () => {
  const profiles: Record<string, Record<string, unknown>> = {
    ac: { ...ARMED, companions: ['simhub.exe'] }
  }
  const { observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await loadAutoCloseModule({
    profiles,
    gamePaths: AC_GAME_PATHS
  })
  readRunningProcessNamesMock.mockResolvedValue(GONE)

  observeProcessScan(RUNNING)
  await advance(MIN_SESSION_MS)
  observeProcessScan(GONE)
  // Inside the window: SimHub switched off, CrewChief switched on.
  profiles.ac.companions = ['crewchief.exe']
  await advance(AUTO_CLOSE_GRACE_MS)

  expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
  const [, options] = killLaunchedAppsMock.mock.calls[0] as unknown as [
    string,
    { companionTargets: Map<string, unknown> }
  ]
  expect([...options.companionTargets.keys()]).toEqual(['name:simhub.exe'])
})

// #987: the apps that wait for the game end with the game's own process, and
// everything else with the launcher, as before. What each close then does to
// real processes is covered in endEachGroup.test.ts.
describe('each group ends with its own process (#987)', () => {
  const CM_PATHS = { ac: 'C:/Games/Content Manager.exe' }
  const VR = { id: 'customapp1', path: 'C:/Tools/VR.exe' }
  const CREW_CHIEF = {
    id: 'customapp2',
    path: 'C:/Tools/CrewChief.exe',
    startWhen: 'gameRunning' as const
  }
  const ONCE_RUNNING = [{ key: CREW_CHIEF.id, path: CREW_CHIEF.path }]
  const raceProfile = (overrides: Record<string, unknown> = {}) => ({
    ...ARMED,
    id: 'race',
    trackedProcessPaths: ['acs.exe'],
    utilities: [VR, CREW_CHIEF],
    ...overrides
  })

  const read = (...names: string[]) => ({ processNames: new Set(names), succeeded: true })
  const CM_ONLY = read('content manager.exe')
  const RACING = read('content manager.exe', 'acs.exe')
  const RACING_WITHOUT_CM = read('acs.exe')
  const NOTHING = read()

  /** Loads the module; `see` is one scan, with the final read answering the same. */
  async function load(opts: {
    profiles?: Record<string, Record<string, unknown>>
    gamePaths?: Record<string, string>
  }) {
    const module = await loadAutoCloseModule({
      profiles: opts.profiles ?? { ac: raceProfile() },
      gamePaths: opts.gamePaths ?? CM_PATHS
    })
    const see = (scan: { processNames: Set<string>; succeeded: boolean }) => {
      readRunningProcessNamesMock.mockResolvedValue(scan)
      module.observeProcessScan(scan)
    }
    return { ...module, see }
  }

  // The S7 measurement of the plan. A profile written before #987 has no app
  // that waits for the game, and nothing about it may change.
  test('an existing profile closes everything when the launcher session ends, as in 1.3.1', async () => {
    const existing = raceProfile({ utilities: [VR, { ...CREW_CHIEF, startWhen: undefined }] })
    const { see, describeAutoClose, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({
      profiles: { ac: existing }
    })

    see(CM_ONLY)
    see(RACING)
    await advance(MIN_SESSION_MS)
    // The second track never looks at such a profile.
    expect(describeAutoClose(monotonicNow)[0].gameTrack).toEqual({
      watchedExeNames: [],
      seenRunningForMs: undefined,
      pendingClose: undefined
    })
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS * 4)
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()

    see(NOTHING)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
    expect(killProfileAppsMock).not.toHaveBeenCalled()
  })

  test("the once-running group closes 15 s after the game's own process exits while CM stays open", async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(CM_ONLY)
    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS - 1)
    expect(killProfileAppsMock).not.toHaveBeenCalled()

    await advance(1)
    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(killProfileAppsMock).toHaveBeenCalledWith('ac', ONCE_RUNNING, { automatic: true })
    // Decided on a fresh read, like the launcher track's close.
    expect(invalidateProcessNameCacheMock).toHaveBeenCalled()

    // Once, not on every scan that still finds the game gone.
    for (let elapsed = 0; elapsed < AUTO_CLOSE_GRACE_MS * 2; elapsed += 2000) {
      await advance(2000)
      see(CM_ONLY)
    }
    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
  })

  test('the before group keeps running through two races and the time between', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(CM_ONLY)
    for (const race of [1, 2]) {
      see(RACING)
      // The watcher starts the group for this race, which keeps the evidence.
      startLaunch('ac', 'watcher')
      endLaunch('ac')
      await advance(MIN_SESSION_MS)
      see(CM_ONLY)
      await advance(AUTO_CLOSE_GRACE_MS)
      expect(killProfileAppsMock).toHaveBeenCalledTimes(race)
      await advance(10 * 60_000)
      see(CM_ONLY)
    }
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
    killProfileAppsMock.mock.calls.forEach((call) =>
      expect(call).toEqual(['ac', ONCE_RUNNING, { automatic: true }])
    )

    see(NOTHING)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
  })

  test('a race starting inside the grace cancels the pending close', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS / 2)
    see(RACING)
    await advance(MIN_SESSION_MS)
    expect(killProfileAppsMock).not.toHaveBeenCalled()

    // The control: the race that cancelled it closes the group when it ends.
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  test('a race only the final read sees cancels the close too', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    readRunningProcessNamesMock.mockResolvedValue(RACING)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killProfileAppsMock).not.toHaveBeenCalled()

    // Not lost either: the group still closes when that race ends.
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  test('a failed read is neither the end of a race nor the end of the close', async () => {
    const { see, observeProcessScan, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(RACING)
    await advance(MIN_SESSION_MS)
    observeProcessScan(READ_FAILED)
    await advance(AUTO_CLOSE_GRACE_MS * 2)
    expect(killProfileAppsMock).not.toHaveBeenCalled()

    see(CM_ONLY)
    readRunningProcessNamesMock.mockResolvedValue(READ_FAILED)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killProfileAppsMock).not.toHaveBeenCalled()

    // The next scan arms again, so one failed read does not lose the close.
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  test('a game started directly closes both groups together once', async () => {
    const direct = raceProfile({ trackedProcessPaths: undefined })
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({
      profiles: { ac: direct },
      gamePaths: AC_GAME_PATHS
    })

    see(RUNNING)
    await advance(MIN_SESSION_MS)
    see(NOTHING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
    expect(killProfileAppsMock).not.toHaveBeenCalled()
  })

  test('a session under two minutes closes nothing in the game track', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(CM_ONLY)
    await advance(MIN_SESSION_MS)
    see(RACING)
    await advance(MIN_SESSION_MS - 1)
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killProfileAppsMock).not.toHaveBeenCalled()
  })

  test('the launcher closing during a race closes nothing until the game exits', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(RACING_WITHOUT_CM)
    await advance(AUTO_CLOSE_GRACE_MS * 4)
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
    expect(killProfileAppsMock).not.toHaveBeenCalled()

    see(NOTHING)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
  })

  // The launcher is back, so its session goes on, and the race is over all the
  // same.
  test('the launcher reopened inside the grace keeps only the before group', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(RACING_WITHOUT_CM)
    see(NOTHING)
    await advance(AUTO_CLOSE_GRACE_MS / 2)
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
  })

  test('the launcher closing after the race moves only its own close', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    await advance(5000)
    see(NOTHING)
    await advance(AUTO_CLOSE_GRACE_MS - 5000)
    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()

    await advance(5000)
    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
  })

  test('the group that closes is the one resolved when the race ended', async () => {
    const profiles = { ac: raceProfile() }
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({ profiles })

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    // Inside the window: VR moved into the group, Crew Chief out of it.
    profiles.ac.utilities = [
      { ...VR, startWhen: 'gameRunning' as const },
      { ...CREW_CHIEF, startWhen: undefined as never }
    ]
    await advance(AUTO_CLOSE_GRACE_MS)

    expect(killProfileAppsMock).toHaveBeenCalledWith('ac', ONCE_RUNNING, { automatic: true })
  })

  // Two slots can point at one exe (#357). In both groups at once, it belongs to
  // the group that must keep running.
  test('an app that is in both groups stays with the before group', async () => {
    const shared = { ...VR, id: 'customapp3', startWhen: 'gameRunning' as const }
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({
      profiles: { ac: raceProfile({ utilities: [VR, CREW_CHIEF, shared] }) }
    })

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)

    expect(killProfileAppsMock).toHaveBeenCalledWith('ac', ONCE_RUNNING, { automatic: true })
  })

  // `killProfileApps` refuses a whole list over one path that is not a file, so
  // an uninstalled app must not keep the rest of its group running.
  test('an app that is no longer on disk does not hold up its group', async () => {
    const gone = { id: 'customapp3', path: 'C:/Tools/not-an-exe', startWhen: 'gameRunning' }
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({
      profiles: { ac: raceProfile({ utilities: [VR, CREW_CHIEF, gone] }) }
    })

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)

    expect(killProfileAppsMock).toHaveBeenCalledWith('ac', ONCE_RUNNING, { automatic: true })
  })

  test.each([
    ['a launch', () => startLaunch('ac')],
    ['another active profile', (profile: Record<string, unknown>) => void (profile.id = 'other')],
    [
      'closing on exit turned off',
      (profile: Record<string, unknown>) => void (profile.closeAppsOnGameExit = false)
    ]
  ])('%s inside the grace stands the close down', async (_case, change) => {
    const profiles: Record<string, Record<string, unknown>> = { ac: raceProfile() }
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({ profiles })

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    change(profiles.ac)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killProfileAppsMock).not.toHaveBeenCalled()
  })

  // Both end together and only the second of the two final reads fails. The
  // launcher's close takes the whole profile down, so there is nothing to retry,
  // and a retry would end an app the user has opened again since (CodeRabbit).
  test('a failed final read is not retried when the launcher track closes everything', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})
    const { beginClose } = await import('../../src/main/processes/closeAppsSignal')
    killLaunchedAppsMock.mockImplementationOnce(async () => {
      const endClose = beginClose('ac')
      await new Promise((resolve) => setTimeout(resolve, 1000))
      endClose()
      return { success: true, closedCount: 2, failures: [] }
    })

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(NOTHING)
    readRunningProcessNamesMock.mockResolvedValueOnce(NOTHING).mockResolvedValueOnce(READ_FAILED)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(readRunningProcessNamesMock).toHaveBeenCalledTimes(2)
    for (let elapsed = 0; elapsed < AUTO_CLOSE_GRACE_MS * 2; elapsed += 2000) {
      await advance(2000)
      see(NOTHING)
    }

    expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
    expect(killProfileAppsMock).not.toHaveBeenCalled()
  })

  // A read fails by timing out after 10 seconds, and the launcher's close needs
  // about one: by the time the failure is known, that close is over.
  test.each([
    ['fails', READ_FAILED],
    ['succeeds', NOTHING]
  ])(
    'a final read that %s after the launcher track closed everything closes nothing more',
    async (_outcome, result) => {
      const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})
      const { beginClose } = await import('../../src/main/processes/closeAppsSignal')
      killLaunchedAppsMock.mockImplementationOnce(async () => {
        const endClose = beginClose('ac')
        await new Promise((resolve) => setTimeout(resolve, 1000))
        endClose()
        return { success: true, closedCount: 2, failures: [] }
      })

      see(RACING)
      await advance(MIN_SESSION_MS)
      see(NOTHING)
      readRunningProcessNamesMock
        .mockResolvedValueOnce(NOTHING)
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10_000))
          return result
        })
      await advance(AUTO_CLOSE_GRACE_MS)
      expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
      for (let elapsed = 0; elapsed < 10_000 + AUTO_CLOSE_GRACE_MS * 2; elapsed += 2000) {
        await advance(2000)
        see(NOTHING)
      }

      expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
      expect(killProfileAppsMock).not.toHaveBeenCalled()
    }
  )

  // The other way round: the game track's read fails first, so its session is
  // back, or even armed again, when the launcher's slower read lets that close
  // begin (CodeRabbit).
  test.each([
    ['is armed again', true],
    ['is only remembered', false]
  ])(
    'a retry that %s when the launcher track closes everything is dropped',
    async (_state, scannedBefore) => {
      const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})
      see(RACING)
      await advance(MIN_SESSION_MS)
      see(NOTHING)
      readRunningProcessNamesMock
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, 3000))
          return NOTHING
        })
        .mockResolvedValueOnce(READ_FAILED)
      await advance(AUTO_CLOSE_GRACE_MS)
      if (scannedBefore) {
        see(NOTHING)
      }
      expect(killLaunchedAppsMock).not.toHaveBeenCalled()
      await advance(3000)
      expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)

      for (let elapsed = 0; elapsed < AUTO_CLOSE_GRACE_MS * 2; elapsed += 2000) {
        see(NOTHING)
        await advance(2000)
      }
      expect(killLaunchedAppsMock).toHaveBeenCalledTimes(1)
      expect(killProfileAppsMock).not.toHaveBeenCalled()
    }
  )

  // Without another close the failed read is only a skipped one: the apps are
  // still running and the next window takes them.
  test('a failed final read is retried when nothing else closed the group', async () => {
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({})
    const { beginClose } = await import('../../src/main/processes/closeAppsSignal')

    see(RACING)
    await advance(MIN_SESSION_MS)
    see(CM_ONLY)
    // Another game's close says nothing about this group, nor does one that was
    // over before the final read began.
    beginClose('ac')()
    readRunningProcessNamesMock.mockImplementationOnce(async () => {
      beginClose('acc')()
      return READ_FAILED
    })
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killProfileAppsMock).not.toHaveBeenCalled()
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)

    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  // Off and on again inside the window is still off: the close the user stopped
  // must not come back, on either track.
  test.each([
    ['a pending close', true],
    ['the race it was turned off in', false]
  ])('closing on exit turned off and on again does not bring back %s', async (_case, raceOver) => {
    const profiles: Record<string, Record<string, unknown>> = { ac: raceProfile() }
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({ profiles })

    see(RACING)
    await advance(MIN_SESSION_MS)
    if (raceOver) see(NOTHING)
    profiles.ac.closeAppsOnGameExit = false
    see(NOTHING)
    profiles.ac.closeAppsOnGameExit = true
    see(NOTHING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killProfileAppsMock).not.toHaveBeenCalled()
    expect(killLaunchedAppsMock).not.toHaveBeenCalled()
  })

  // The race is followed to its end even when nothing waits for the game any
  // more. Left behind, its evidence would end a race that is long over the
  // moment an app is put back into the group.
  test('an app put back into the group after the race is not closed by that race', async () => {
    const profiles: Record<string, Record<string, unknown>> = { ac: raceProfile() }
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({ profiles })

    see(RACING)
    await advance(MIN_SESSION_MS)
    profiles.ac.utilities = [VR]
    see(RACING)
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)
    profiles.ac.utilities = [VR, CREW_CHIEF]
    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS * 2)

    expect(killProfileAppsMock).not.toHaveBeenCalled()
  })

  // The names travel with the session (#874), on this track too: a secondary
  // repointed mid-race is not the race ending.
  test("the game's own process renamed in the profile mid-race is not its exit", async () => {
    const profiles = { ac: raceProfile() }
    const { see, AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } = await load({ profiles })

    see(RACING)
    await advance(MIN_SESSION_MS)
    profiles.ac.trackedProcessPaths = ['acs_pro.exe']
    see(RACING)
    await advance(AUTO_CLOSE_GRACE_MS * 2)
    expect(killProfileAppsMock).not.toHaveBeenCalled()

    see(CM_ONLY)
    await advance(AUTO_CLOSE_GRACE_MS)
    expect(killProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  test('the debug snapshot reports both tracks', async () => {
    const { see, describeAutoClose, MIN_SESSION_MS } = await load({})

    see(RACING)
    await advance(MIN_SESSION_MS)
    expect(describeAutoClose(monotonicNow)).toEqual([
      expect.objectContaining({
        gameKey: 'ac',
        armed: true,
        watchedExeNames: ['content manager.exe', 'acs.exe'],
        seenRunningForMs: MIN_SESSION_MS,
        gameTrack: {
          watchedExeNames: ['acs.exe'],
          seenRunningForMs: MIN_SESSION_MS,
          pendingClose: undefined
        }
      })
    ])

    see(CM_ONLY)
    const [afterTheRace] = describeAutoClose(monotonicNow)
    expect(afterTheRace.pendingClose).toBeUndefined()
    expect(afterTheRace.gameTrack).toMatchObject({
      seenRunningForMs: undefined,
      pendingClose: {
        firesInMs: 15_000,
        armedExeNames: ['acs.exe'],
        armedCloseTargets: [CREW_CHIEF.path],
        stillSameArming: true
      }
    })
  })
})
