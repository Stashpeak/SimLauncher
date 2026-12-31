import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

type MockIpcHandler = (...args: unknown[]) => Promise<unknown>

const launchProfileApps = vi.fn()
const killProfileApps = vi.fn()
const killLaunchedApps = vi.fn()
const readRunningProcessNames = vi.fn()
const buildActiveProfileLaunchEntries = vi.fn()
const buildNamedProfileLaunchEntries = vi.fn()
// The slot-membership rule lives in profiles.ts and is pinned there against the
// real store; here it only has to say which slots leave.
const getNamedProfileLeavingKeys = vi.fn((): string[] => [])
// Whether the stored set still has the switch's target profile (#843).
const hasStoredNamedProfile = vi.fn(() => true)
// Backed by the REAL src/main/processes/state.ts implementation (assigned in
// loadLaunchHandlers below) rather than a bare vi.fn() stub — these tests are
// about the IPC handlers' registration/cancellation WIRING (#716: the two
// pre-launch windows where a Close Apps click used to find nothing to abort),
// so they need the actual AbortController bookkeeping, not a mock of it.
const registerActiveLaunch = vi.fn()
const unregisterActiveLaunch = vi.fn()
// Models spawn.ts's `activeLaunches.size > 0` gate. Default false (nothing in
// flight); the eviction-guard regression tests below flip it to true.
const isAnyLaunchActive = vi.fn(() => false)
// Models spawn.ts's post-launch settle window. Default: no window running.
const getLaunchSettleRefusal = vi.fn((): string | undefined => undefined)
const getLaunchSettleRemainingMs = vi.fn(() => 0)
const getMainLaunchState = vi.fn()
// The game watcher (#987). Its own behaviour is pinned in gameWatcher.test.ts;
// here it only has to answer, so the launch flow around it can be checked.
const armLaunchWatcher = vi.fn()
const isGameWatcherInSession = vi.fn(() => false)
const invalidateProcessNameCache = vi.fn()
const getActiveProfileForGame = vi.fn()
const hasGameRunningUtilities = vi.fn(() => false)
// Close Apps' epoch as the launch flow reads it. A test models a Close Apps
// click by bumping it; the real signal is pinned in processes.test.ts.
let closeAppsEpoch = 0

const GAME_ENTRY = { key: 'iracing', path: 'C:/Games/iRacingUI.exe' }
const SIMHUB_ENTRY = { key: 'simhub', path: 'C:/Tools/SimHub.exe' }
const CREWCHIEF_ENTRY = { key: 'crewchief', path: 'C:/Tools/CrewChief.exe' }

function exeNameOf(appPath: string) {
  return appPath.split(/[\\/]/).pop()!.toLowerCase()
}

// Configured paths whose IMAGE NAME is in the tasklist but which nothing is
// actually running at — the #674 collision shape, and the only thing this suite
// can say about paths at all (see the mock below). Empty by default, so every
// test that predates #674 keeps exactly its old meaning.
const collidingPaths = new Set<string>()

// Exe names whose file is missing on disk. Every other `.exe` fixture path
// exists, so the switch plan's missing-exe rule (#876) decides nothing unless a
// test says so.
const missingExeNames = new Set<string>()

// Names set in Settings, which the switch's dialog and toast use (#879).
const appNames: Record<string, string> = {}

// Flushes the microtask queue via a macrotask boundary (setImmediate always
// runs after every microtask already queued). Used to let an IPC handler
// advance past a real `await` (e.g. readRunningProcessNames' default resolved
// mock) up to its next call, so a test can land an abort exactly inside a
// specific pre-launch window (#716).
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function loadLaunchHandlers() {
  const { clearIpcHandlers } = await import('electron')
  ;(clearIpcHandlers as () => void)()

  vi.doMock('fs', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs')
    const existsSync = (filePath: unknown) =>
      typeof filePath === 'string' &&
      /\.exe$/i.test(filePath) &&
      !missingExeNames.has(exeNameOf(filePath))
    return { ...actual, default: { ...actual, existsSync }, existsSync }
  })

  const stateModule = await import('../../src/main/processes/state')
  const switchClaimModule = await import('../../src/main/processes/switchClaim')
  registerActiveLaunch.mockImplementation(stateModule.registerActiveLaunch)
  unregisterActiveLaunch.mockImplementation(stateModule.unregisterActiveLaunch)

  const processesMock = {
    launchProfileApps,
    killProfileApps,
    killLaunchedApps,
    readRunningProcessNames,
    // A COPY of the name-only half of the real helper, plus `collidingPaths` as
    // the path dimension. This suite mocks the module that owns the #674
    // decision rule, so it cannot pin the rule — that is
    // configuredPathState.test.ts, against the real implementation. What it does
    // pin is that ipc/launch.ts asks the PATH-verified question at all, which is
    // observable here precisely because `collidingPaths` can disagree with the
    // name set.
    resolveRunningConfiguredPaths: async (processNames: Set<string>, appPaths: string[]) =>
      new Set(
        appPaths.filter(
          (appPath) => processNames.has(exeNameOf(appPath)) && !collidingPaths.has(appPath)
        )
      ),
    getRunningApps: vi.fn(async () => []),
    subscribeRunningApps: vi.fn(),
    unsubscribeRunningApps: vi.fn(),
    registerActiveLaunch,
    unregisterActiveLaunch,
    isAnyLaunchActive,
    getLaunchSettleRefusal,
    getLaunchSettleRemainingMs,
    getMainLaunchState,
    // Real implementation, resolved lazily so the handlers' second gate half
    // reads the same registry the tests pre-register controllers into (#716
    // inverse window).
    hasOtherActiveLaunchControllers: (except?: AbortController) =>
      stateModule.hasOtherActiveLaunchControllers(except),
    // Real, so a test can register a pending handoff and see whether the switch
    // killed it (#873).
    cancelDepartingHandoffs: stateModule.cancelDepartingHandoffs,
    // Real, so a registered handoff is what makes an entry count as present
    // to the switch plan (#876).
    isLaunchAwaitingElevation: stateModule.isLaunchAwaitingElevation,
    getPendingHandoffsForSlots: stateModule.getPendingHandoffsForSlots,
    mayRunElevated: stateModule.mayRunElevated,
    // Real, so a test can see the switch's claim held and released (#987).
    claimProfileSwitch: switchClaimModule.claimProfileSwitch,
    armProfileSwitchBackstop: switchClaimModule.armProfileSwitchBackstop,
    releaseProfileSwitch: switchClaimModule.releaseProfileSwitch,
    // Real, so Launch is refused by the claim a test actually holds (#840).
    getProfileSwitchLaunchRefusal: switchClaimModule.getProfileSwitchLaunchRefusal,
    beginProfileSwitch: switchClaimModule.beginProfileSwitch,
    armLaunchWatcher,
    isGameWatcherInSession,
    invalidateProcessNameCache,
    getCloseAppsEpoch: () => closeAppsEpoch
  }
  vi.doMock('../processes', () => processesMock)
  vi.doMock('/src/main/processes.ts', () => processesMock)
  vi.doMock('../../src/main/processes', () => processesMock)
  vi.doMock('../../src/main/processes.ts', () => processesMock)

  // Copy of the real identity function, because this suite mocks the module that
  // owns it. The rule is pinned against the real one in profiles.test.ts.
  const profilesMock = {
    buildActiveProfileLaunchEntries,
    buildNamedProfileLaunchEntries,
    getNamedProfileLeavingKeys,
    hasStoredNamedProfile,
    getActiveProfileForGame,
    hasGameRunningUtilities,
    getProfileLaunchEntryId: (entry: { key: string; path: string }) =>
      `${entry.key} ${entry.path.toLowerCase().replace(/\\/g, '/')}`
  }
  vi.doMock('../profiles', () => profilesMock)
  vi.doMock('/src/main/profiles.ts', () => profilesMock)
  vi.doMock('../../src/main/profiles', () => profilesMock)
  vi.doMock('../../src/main/profiles.ts', () => profilesMock)

  const storeMock = {
    KNOWN_GAME_KEYS: new Set(['iracing']),
    getStoredStringRecord: vi.fn((key: string) =>
      key === 'gamePaths' ? { iracing: GAME_ENTRY.path } : key === 'appNames' ? appNames : {}
    )
  }
  vi.doMock('../store', () => storeMock)
  vi.doMock('/src/main/store.ts', () => storeMock)
  vi.doMock('../../src/main/store', () => storeMock)
  vi.doMock('../../src/main/store.ts', () => storeMock)

  const launchModule = await import('../../src/main/ipc/launch')
  launchModule.registerLaunchHandlers()
  const { __ipcHandlers } = await import('electron')
  return __ipcHandlers as Record<string, MockIpcHandler>
}

// `once`: the switch's claim watches its owner for `destroyed` (#987).
const sender = { id: 1, once: vi.fn() }
const event = { sender }

type PlanApp = { id: string; name: string; elevated?: boolean }
type SwitchPreview = { close: PlanApp[]; cancelPrompts: PlanApp[]; start: PlanApp[] }

// The plan's counts, for the tests written when the dialog counted (#876). It
// names the apps now (#879).
function counts(preview: unknown) {
  const plan = preview as SwitchPreview
  return {
    toStopCount: plan.close.length + plan.cancelPrompts.length,
    toStartCount: plan.start.length
  }
}

// What the user confirms in the switch's dialog: every app the plan closes or
// whose prompt it cancels, by the ids the plan gives them (#879).
async function confirmedIds(
  handlers: Record<string, MockIpcHandler>,
  from = 'p-from',
  to = 'p-to'
): Promise<string[]> {
  const plan = (await handlers['get-profile-switch-diff'](
    event,
    'iracing',
    from,
    to
  )) as SwitchPreview
  return [...plan.close, ...plan.cancelPrompts].map((app) => app.id)
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  collidingPaths.clear()
  missingExeNames.clear()
  for (const key of Object.keys(appNames)) delete appNames[key]
  closeAppsEpoch = 0
  isAnyLaunchActive.mockReturnValue(false)
  getLaunchSettleRefusal.mockReturnValue(undefined)
  getLaunchSettleRemainingMs.mockReturnValue(0)
  getNamedProfileLeavingKeys.mockReturnValue([])
  hasStoredNamedProfile.mockReturnValue(true)
  readRunningProcessNames.mockResolvedValue({ processNames: new Set(), succeeded: true })
  launchProfileApps.mockResolvedValue({ success: true, launchedCount: 1, skippedCount: 0 })
  armLaunchWatcher.mockReturnValue({ armed: true })
  isGameWatcherInSession.mockReturnValue(false)
  getActiveProfileForGame.mockReturnValue(undefined)
  hasGameRunningUtilities.mockReturnValue(false)
  // Closes every entry it is given, as the kill does when each runs at its own
  // image name (#879 names only what the kill closed).
  killProfileApps.mockImplementation(async (_gameKey: string, entries: { path: string }[]) => ({
    success: true,
    closedCount: entries.length,
    failedCount: 0,
    failures: [],
    closedPaths: entries.map((entry) => entry.path)
  }))
})

// Every switch that gets past its close phase hands out a claim and arms its
// 60 s backstop when it replies (#987). Ended here, which clears the timer, so
// no test leaves one ticking into the next (the #1159 leak shape #1170 fixed for
// the running-apps poll). Through the window going away, the one end that needs
// no token: each listener belongs to the module instance this test's handlers
// used.
afterEach(() => {
  sender.once.mock.calls
    .filter(([eventName]) => eventName === 'destroyed')
    .forEach(([, listener]) => (listener as () => void)())
  sender.once.mockClear()
  vi.useRealTimers()
})

test('launch-profile rejects unknown or malformed game keys without launching', async () => {
  const handlers = await loadLaunchHandlers()

  await expect(handlers['launch-profile'](event, 'doom')).resolves.toEqual({
    success: false,
    error: 'Unknown game key'
  })
  await expect(handlers['launch-profile'](event, 42)).resolves.toEqual({
    success: false,
    error: 'Invalid argument'
  })
  expect(launchProfileApps).not.toHaveBeenCalled()
})

test('launch-profile reports an empty profile instead of delegating', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([])

  await expect(handlers['launch-profile'](event, 'iracing')).resolves.toEqual({
    success: false,
    error: 'No executable paths configured for this profile.'
  })
  expect(launchProfileApps).not.toHaveBeenCalled()
})

test('launch-profile delegates the built entries with the renderer sender', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])

  await handlers['launch-profile'](event, 'iracing')

  expect(launchProfileApps).toHaveBeenCalledWith(sender, 'iracing', [GAME_ENTRY, SIMHUB_ENTRY])
})

// Double-launch prevention: relaunch must only start the entries whose exe is
// NOT already running, otherwise a second SimHub/game instance spawns.
test('relaunch-missing-profile launches only entries that are not running', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY, CREWCHIEF_ENTRY])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['simhub.exe']),
    succeeded: true
  })

  await handlers['relaunch-missing-profile'](event, 'iracing')

  // #716: registered BEFORE the tasklist scan above, and threaded through so
  // launchProfileApps shares it instead of minting its own fresh (never
  // aborted) controller.
  expect(registerActiveLaunch).toHaveBeenCalledWith('iracing')
  const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
  expect(launchProfileApps).toHaveBeenCalledWith(sender, 'iracing', [GAME_ENTRY, CREWCHIEF_ENTRY], {
    controller
  })
})

test('relaunch-missing-profile is a no-op when everything is already running', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'simhub.exe']),
    succeeded: true
  })

  await expect(handlers['relaunch-missing-profile'](event, 'iracing')).resolves.toEqual({
    success: true,
    message: 'All profile apps are already running.',
    launchedCount: 0,
    skippedCount: 0
  })
  expect(launchProfileApps).not.toHaveBeenCalled()
  // #716: this early return (nothing to relaunch) never reaches
  // launchProfileApps, which is the only other place that unregisters the
  // controller — the handler itself must release it here, or a Close Apps
  // click after this call keeps "finding" a controller for an already-ended
  // relaunch attempt.
  expect(registerActiveLaunch).toHaveBeenCalledWith('iracing')
  const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
  expect(unregisterActiveLaunch).toHaveBeenCalledWith('iracing', controller)
})

// #716 regression: Close Apps landing during the pre-scan tasklist read (the
// `await readRunningProcessNames()` above the launchProfileApps call) used to
// have nothing registered yet to abort — the sequence would then launch with
// a fresh, un-aborted controller right after the user asked to close
// everything. registerActiveLaunch must run BEFORE that scan so the abort
// lands on a real registration.
test('relaunch-missing-profile honors a Close Apps click landing during its pre-scan', async () => {
  const handlers = await loadLaunchHandlers()
  const { abortActiveLaunches } = await import('../../src/main/processes/state')
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])

  let resolveScan!: (value: { processNames: Set<string>; succeeded: boolean }) => void
  readRunningProcessNames.mockReturnValue(
    new Promise((resolve) => {
      resolveScan = resolve
    })
  )
  // Models launchProfileApps' real documented contract (already covered end
  // to end in tests/main/processes.test.ts): it must not spawn anything once
  // the shared controller is aborted, and must report `cancelled: true`.
  launchProfileApps.mockImplementation(async (_s, _k, entries, options) => {
    if (options?.controller?.signal.aborted) {
      return { success: false, cancelled: true, launchedCount: 0 }
    }
    return { success: true, launchedCount: entries.length, skippedCount: 0 }
  })

  const resultPromise = handlers['relaunch-missing-profile'](event, 'iracing')

  // registerActiveLaunch runs synchronously before the pre-scan await, so by
  // this point (still in the same tick) there is already something for a
  // real Close Apps click to abort.
  abortActiveLaunches('iracing')
  resolveScan({ processNames: new Set(), succeeded: true })

  await expect(resultPromise).resolves.toMatchObject({ success: false, cancelled: true })
})

// #716 regression: the IPC handler's own controller bookkeeping must not race
// ahead of launchProfileApps actually finishing. `return launchProfileApps(...)`
// (no `await`) would run the handler's finally as soon as the promise is
// obtained — unregistering the controller from the registry WHILE the launch
// loop is still using it, making a Close Apps click during the loop a no-op
// again for the remainder of the sequence.
test('relaunch-missing-profile keeps its controller registered until launchProfileApps actually finishes', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])
  readRunningProcessNames.mockResolvedValue({ processNames: new Set(), succeeded: true })

  let resolveLaunch!: (value: unknown) => void
  launchProfileApps.mockReturnValue(
    new Promise((resolve) => {
      resolveLaunch = resolve
    })
  )

  const resultPromise = handlers['relaunch-missing-profile'](event, 'iracing')
  await flushMicrotasks()

  expect(launchProfileApps).toHaveBeenCalled()
  expect(unregisterActiveLaunch).not.toHaveBeenCalled()

  resolveLaunch({ success: true, launchedCount: 2, skippedCount: 0 })
  await resultPromise

  expect(unregisterActiveLaunch).toHaveBeenCalled()
})

// #716 review finding (registry eviction): the handlers register BEFORE
// launchProfileApps' `activeLaunches.size > 0` gate ever runs. Without their
// own mirror of that gate, a second request for the same gameKey while a
// launch is already in flight would registerActiveLaunch → EVICT the
// in-flight sequence's controller from the registry, then bounce off the
// gate, then its finally would delete its own controller — leaving the
// registry EMPTY while the first launch loop still runs. A Close Apps click
// after that finds nothing to abort: the #670 bug class, reintroduced via a
// new path. The handler must bail out via isAnyLaunchActive() BEFORE
// registering.
test('relaunch-missing-profile while a launch is in flight does not evict the in-flight controller', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])

  // The in-flight launch loop's own controller (what spawn.ts registered).
  const inFlight = state.registerActiveLaunch('iracing')
  isAnyLaunchActive.mockReturnValue(true)
  // Faithful to the real gate: launchProfileApps would refuse anyway. The
  // point of this test is that the handler must never get far enough to
  // evict `inFlight` from the registry on the way to that refusal.
  launchProfileApps.mockResolvedValue({
    success: false,
    error: 'Another profile is already launching.'
  })

  try {
    await expect(handlers['relaunch-missing-profile'](event, 'iracing')).resolves.toEqual({
      success: false,
      error: 'Another profile is already launching.'
    })

    // The handler must not have registered (and thus evicted) anything...
    expect(registerActiveLaunch).not.toHaveBeenCalled()
    // ...so a Close Apps click still reaches the in-flight launch loop.
    state.abortActiveLaunches('iracing')
    expect(inFlight.signal.aborted).toBe(true)
  } finally {
    state.unregisterActiveLaunch('iracing', inFlight)
  }
})

test('switch-profile-apps while a launch is in flight does not evict the in-flight controller', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })

  const inFlight = state.registerActiveLaunch('iracing')
  isAnyLaunchActive.mockReturnValue(true)
  launchProfileApps.mockResolvedValue({
    success: false,
    error: 'Another profile is already launching.'
  })

  try {
    await expect(
      handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')
    ).resolves.toEqual({
      success: false,
      error: 'Another profile is already launching.'
    })

    expect(registerActiveLaunch).not.toHaveBeenCalled()
    // The bail-out must also come before the kill phase: killing the outgoing
    // profile's apps as part of a switch that can never proceed would leave
    // the user with apps closed and nothing started.
    expect(killProfileApps).not.toHaveBeenCalled()
    state.abortActiveLaunches('iracing')
    expect(inFlight.signal.aborted).toBe(true)
  } finally {
    state.unregisterActiveLaunch('iracing', inFlight)
  }
})

// #716 review finding, INVERSE window of the isAnyLaunchActive guard: during
// another handler's pre-launch async window (relaunch's scan / the switch's
// kill phase) the controller IS registered but launchProfileApps has not
// started yet — spawn.ts's activeLaunches Set is still empty, so
// isAnyLaunchActive() reports false. A second relaunch/switch for the same
// game used to pass the guard on that alone and registerActiveLaunch would
// evict the first handler's controller: Close Apps then aborted only the
// newer one and the first sequence still proceeded to launch. The gate must
// also count pre-registered controllers (hasOtherActiveLaunchControllers).
test('relaunch-missing-profile is rejected while another handler is in its pre-launch window (no eviction)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])

  // Another handler's pre-launch window: registered, but no active launch —
  // isAnyLaunchActive stays at its default false. That's the whole point.
  const inFlight = state.registerActiveLaunch('iracing')

  try {
    await expect(handlers['relaunch-missing-profile'](event, 'iracing')).resolves.toEqual({
      success: false,
      error: 'Another profile is already launching.'
    })

    expect(registerActiveLaunch).not.toHaveBeenCalled()
    state.abortActiveLaunches('iracing')
    expect(inFlight.signal.aborted).toBe(true)
  } finally {
    state.unregisterActiveLaunch('iracing', inFlight)
  }
})

test('switch-profile-apps is rejected while another handler is in its pre-launch window (no eviction)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })

  const inFlight = state.registerActiveLaunch('iracing')

  try {
    await expect(
      handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')
    ).resolves.toEqual({
      success: false,
      error: 'Another profile is already launching.'
    })

    expect(registerActiveLaunch).not.toHaveBeenCalled()
    expect(killProfileApps).not.toHaveBeenCalled()
    state.abortActiveLaunches('iracing')
    expect(inFlight.signal.aborted).toBe(true)
  } finally {
    state.unregisterActiveLaunch('iracing', inFlight)
  }
})

// #875: the settle half of launchProfileApps' gate was only asked inside
// launchProfileApps, AFTER the switch's kill phase. A switch landing in the
// window closed the outgoing profile's apps, then the incoming start was
// refused and the renderer skipped the save: apps closed, nothing started,
// profile unchanged. Reachable on 1.3.0 without a reload, because main arms
// the window after any attempted launch (failed spawns too) while the
// renderer arms its copy only when something started.
test('switch-profile-apps in the settle window is refused before anything is closed', async () => {
  const handlers = await loadLaunchHandlers()
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })
  const refusal = 'Launch is settling. Try again in 4s.'
  getLaunchSettleRefusal.mockReturnValue(refusal)
  getLaunchSettleRemainingMs.mockReturnValue(3500)
  // Faithful to the real gate: launchProfileApps refuses inside the window.
  launchProfileApps.mockResolvedValue({ success: false, error: refusal })

  // The refusal carries the window too, so a renderer that was idle while main
  // settled holds its lock for the rest of it.
  await expect(
    handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')
  ).resolves.toEqual({ success: false, error: refusal, settleRemainingMs: 3500 })

  expect(killProfileApps).not.toHaveBeenCalled()
  expect(registerActiveLaunch).not.toHaveBeenCalled()
  expect(launchProfileApps).not.toHaveBeenCalled()
})

// A target deleted after the menu was drawn (#843). The entry builder falls back
// to the first profile for an unknown id, so the switch used to close the
// outgoing apps and start that profile's, and the commit that follows refuses
// the missing id: apps moved, profile unchanged, which #879 decision 5 rules out.
test('switch-profile-apps to a profile that no longer exists is refused before anything is closed', async () => {
  const handlers = await loadLaunchHandlers()
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1'])
  hasStoredNamedProfile.mockImplementation(
    ((_gameKey: string, profileId: string) => profileId !== 'p-to') as () => boolean
  )

  await expect(
    handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')
  ).resolves.toMatchObject({ success: false, error: expect.stringContaining('no longer exists') })

  expect(hasStoredNamedProfile).toHaveBeenCalledWith('iracing', 'p-to')
  expect(registerActiveLaunch).not.toHaveBeenCalled()
  expect(killProfileApps).not.toHaveBeenCalled()
  expect(launchProfileApps).not.toHaveBeenCalled()
})

// #875: the renderer's launch lock mirrors main's settle window rather than
// keeping a copy armed on `launchedCount`, which disagreed with main after a
// launch in which every app failed. So every launch-family reply carries the
// window as it stands once the handler is done, read AFTER the launch, which is
// what armed it.
test('every launch-family reply carries the settle window main armed', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY] : [GAME_ENTRY, SIMHUB_ENTRY]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe']),
    succeeded: true
  })
  // A launch in which every app failed: nothing started, and main still arms
  // the window, because it arms it on any attempt.
  launchProfileApps.mockImplementation(async () => {
    getLaunchSettleRemainingMs.mockReturnValue(10000)
    return { success: false, error: 'Failed to launch SimHub.exe: spawn EACCES', launchedCount: 0 }
  })

  for (const [channel, args] of [
    ['launch-profile', ['iracing']],
    ['relaunch-missing-profile', ['iracing']],
    ['switch-profile-apps', ['iracing', 'p-from', 'p-to']]
  ] as const) {
    getLaunchSettleRemainingMs.mockReturnValue(0)
    await expect(handlers[channel](event, ...args)).resolves.toMatchObject({
      success: false,
      launchedCount: 0,
      settleRemainingMs: 10000
    })
  }
  expect(launchProfileApps).toHaveBeenCalledTimes(3)
})

test('a reply carries no settle window when none runs', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY])

  const result = (await handlers['launch-profile'](event, 'iracing')) as Record<string, unknown>

  expect(result.success).toBe(true)
  expect('settleRemainingMs' in result).toBe(false)
})

// THE profile-switch invariant: switching profiles mid-session must never
// stop (or relaunch) the running sim itself — only the companion apps differ.
test('switch-profile-apps never kills or relaunches the game executable', async () => {
  const handlers = await loadLaunchHandlers()
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })

  const result = (await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )) as {
    success: boolean
  }

  expect(result.success).toBe(true)
  // #716: the switch registers its OWN controller before doing any of its
  // async pre-launch work, and must pass it as `except` to its own
  // killProfileApps call — otherwise that call's abortActiveLaunches(gameKey)
  // would self-abort the switch it is in the middle of performing (the
  // "self-abort trap" from the issue's fix sketch). The SAME controller is
  // then threaded into launchProfileApps for the incoming profile.
  expect(registerActiveLaunch).toHaveBeenCalledWith('iracing')
  const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
  expect(controller.signal.aborted).toBe(false)
  expect(killProfileApps).toHaveBeenCalledWith('iracing', [utilA], { except: controller })
  expect(launchProfileApps).toHaveBeenCalledWith(sender, 'iracing', [utilB], {
    controller,
    profileId: 'p-to'
  })
  expect(unregisterActiveLaunch).toHaveBeenCalledWith('iracing', controller)
})

// #716 regression: Close Apps landing during the switch's OWN kill phase
// (killProfileApps stopping the outgoing profile's apps, which the issue
// calls out as potentially taking seconds via WMI lookups) used to have no
// effect on the switch already in flight — profile B would still launch
// right after. The switch's controller must still be shared with
// launchProfileApps so that check catches it.
test('switch-profile-apps honors a Close Apps click landing during its own kill phase', async () => {
  const handlers = await loadLaunchHandlers()
  const { abortActiveLaunches } = await import('../../src/main/processes/state')
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })

  let resolveKill!: (value: {
    success: boolean
    closedCount: number
    failedCount: number
    failures: unknown[]
  }) => void
  const ids = await confirmedIds(handlers)
  killProfileApps.mockReturnValue(
    new Promise((resolve) => {
      resolveKill = resolve
    })
  )
  launchProfileApps.mockImplementation(async (_s, _k, entries, options) => {
    if (options?.controller?.signal.aborted) {
      return { success: false, cancelled: true, launchedCount: 0 }
    }
    return { success: true, launchedCount: entries.length, skippedCount: 0 }
  })

  const resultPromise = handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)

  // Let the handler reach and call killProfileApps (the "kill phase") before
  // landing the abort — a real Close Apps click while that call is still
  // pending must still stop profile B from launching once it resolves.
  await flushMicrotasks()
  abortActiveLaunches('iracing')
  resolveKill({ success: true, closedCount: 1, failedCount: 0, failures: [] })

  await expect(resultPromise).resolves.toMatchObject({ success: false, cancelled: true })
  expect(launchProfileApps).not.toHaveBeenCalledWith(sender, 'iracing', [utilB], {
    controller: expect.objectContaining({ signal: expect.objectContaining({ aborted: false }) })
  })
})

// #716 Codex P2: the entries-to-start === 0 early-success return never
// checked the abort signal. A Close Apps click during the pre-scan or the
// kill phase, on a switch where profile B has nothing new to start, returned
// plain success — and the renderer committed the profile switch the user had
// just cancelled. Inconsistent with the has-apps-to-start path, which reports
// the same abort as cancelled via launchProfileApps.
test('switch-profile-apps with nothing to start reports cancelled when Close Apps aborted mid-switch', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  // Profile B carries only the game exe, which the handler filters out of the
  // switch — so entriesToStart is guaranteed empty and the early return runs.
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })

  let resolveKill!: (value: {
    success: boolean
    closedCount: number
    failedCount: number
    failures: unknown[]
  }) => void
  const ids = await confirmedIds(handlers)
  killProfileApps.mockReturnValue(
    new Promise((resolve) => {
      resolveKill = resolve
    })
  )

  const resultPromise = handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)

  // Let the handler reach the kill phase, then land the Close Apps abort
  // while the kill is still pending.
  await flushMicrotasks()
  state.abortActiveLaunches('iracing')
  resolveKill({ success: true, closedCount: 1, failedCount: 0, failures: [] })

  // Must be the same cancelled shape launchProfileApps produces on abort —
  // NOT success — so the renderer's `result.cancelled` branch handles both
  // paths identically and does not commit the cancelled switch.
  await expect(resultPromise).resolves.toMatchObject({
    success: false,
    cancelled: true,
    message: 'Launch cancelled: closed apps instead.',
    launchedCount: 0
  })
  expect(launchProfileApps).not.toHaveBeenCalled()
})

// #716: the entries-to-start === 0 branch returns before ever calling
// launchProfileApps (nothing new needs to start), so — like the analogous
// relaunch-missing-profile no-op path — the handler itself must release the
// controller it registered up front.
test('switch-profile-apps unregisters its controller when nothing new needs to start', async () => {
  const handlers = await loadLaunchHandlers()
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY] : [GAME_ENTRY]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe']),
    succeeded: true
  })

  await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')

  expect(launchProfileApps).not.toHaveBeenCalled()
  expect(registerActiveLaunch).toHaveBeenCalledWith('iracing')
  const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
  expect(unregisterActiveLaunch).toHaveBeenCalledWith('iracing', controller)
})

// #873: the leaving slots' pending prompts die BEFORE anything of the incoming
// profile starts. Left to the renderer's save-profile, which only runs once this
// handler returns, they outlived an incoming launch that can wait ten seconds
// on each elevated app, and a Yes in that window started an app of the profile
// being left. A pending app is in no tasklist, so the kill phase never sees it:
// nothing here is running. The retained slot's prompt and the game's own
// survive, the switch's own controller is not aborted, and the count rides on
// the switch's reply.
test('switch-profile-apps kills the leaving prompts before the incoming launch (#873)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  const leaving = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const retained = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  const incoming = { key: 'customapp3', path: 'C:/Tools/UtilC.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, leaving, retained] : [GAME_ENTRY, retained, incoming]
  )
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1'])
  const killed: string[] = []
  ;[GAME_ENTRY, leaving, retained].forEach((entry, index) => {
    state.registerPendingElevatedHandoff(9001 + index, {
      gameKey: 'iracing',
      appKey: entry.key,
      appPath: entry.path,
      cancel: () => {
        killed.push(entry.key)
        return true
      }
    })
  })
  let killedBeforeLaunch: string[] = []
  launchProfileApps.mockImplementationOnce(async () => {
    killedBeforeLaunch = [...killed]
    return { success: true, launchedCount: 1, skippedCount: 0 }
  })

  const result = (await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )) as {
    success: boolean
    strandedConsentPrompts?: number
  }

  expect(getNamedProfileLeavingKeys).toHaveBeenCalledWith('iracing', 'p-from', 'p-to')
  expect(killedBeforeLaunch).toEqual(['customapp1'])
  expect(killed).toEqual(['customapp1'])
  expect(killProfileApps).not.toHaveBeenCalled()
  const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
  expect(controller.signal.aborted).toBe(false)
  expect(result).toMatchObject({ success: true, strandedConsentPrompts: 1 })
})

// #674 wiring. Every "is this running?" question in this file used to be
// answered from the tasklist NAME set alone, so an unrelated process sharing an
// exe name spoke for a configured app. `collidingPaths` is how this suite says
// "the name is in the tasklist, but nothing of ours is at that path"; the
// decision rule that produces that answer for real is pinned in
// configuredPathState.test.ts.
test('relaunch-missing-profile relaunches an app a same-named stranger masked (#674)', async () => {
  const handlers = await loadLaunchHandlers()
  buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'simhub.exe']),
    succeeded: true
  })
  collidingPaths.add(SIMHUB_ENTRY.path)

  await handlers['relaunch-missing-profile'](event, 'iracing')

  const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
  expect(launchProfileApps).toHaveBeenCalledWith(sender, 'iracing', [SIMHUB_ENTRY], { controller })
})

// The counts here are read out to the user in a confirmation dialog, so a
// name-only answer promised to stop an app nothing was running and to start
// nothing when a start was needed (#674).
test('get-profile-switch-diff does not count a stranger as a running slot (#674)', async () => {
  const handlers = await loadLaunchHandlers()
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe', 'utilb.exe']),
    succeeded: true
  })
  // Neither utility is really running: something else on the system holds both
  // names. So the outgoing slot needs no stop, and the incoming one needs a
  // start that the name-only reading refused it.
  collidingPaths.add(utilA.path)
  collidingPaths.add(utilB.path)

  expect(
    counts(await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to'))
  ).toEqual({ toStopCount: 0, toStartCount: 1 })
})

// And the action has to agree with the dialog that announced it, or the user
// confirms one thing and gets another.
test('switch-profile-apps does not kill a slot only a stranger was running (#674)', async () => {
  const handlers = await loadLaunchHandlers()
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe', 'utilb.exe']),
    succeeded: true
  })
  collidingPaths.add(utilA.path)
  collidingPaths.add(utilB.path)

  await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')

  expect(killProfileApps).not.toHaveBeenCalled()
  const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
  expect(launchProfileApps).toHaveBeenCalledWith(
    sender,
    'iracing',
    [utilB],
    expect.objectContaining({ controller })
  )
})

test('get-profile-switch-diff counts stops/starts without the game executable', async () => {
  const handlers = await loadLaunchHandlers()
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })

  expect(
    counts(await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to'))
  ).toEqual({ toStopCount: 1, toStartCount: 1 })
})

// #591: the renderer launches the incoming profile's apps and only saves the
// new activeProfileId afterwards, so anything resolving "the active profile"
// from the store mid-switch gets the OUTGOING one. Whether the launched apps
// are tracked at all now depends on that, so the handler has to name the
// profile it is actually launching.
test('switch-profile-apps tells the launch which profile it is launching (#591)', async () => {
  const handlers = await loadLaunchHandlers()
  const utilA = { key: 'customapp1', path: 'C:/Tools/UtilA.exe' }
  const utilB = { key: 'customapp2', path: 'C:/Tools/UtilB.exe' }
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, utilA] : [GAME_ENTRY, utilB]
  )
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'utila.exe']),
    succeeded: true
  })
  launchProfileApps.mockResolvedValue({ success: true, launchedCount: 1, skippedCount: 0 })

  await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )

  expect(launchProfileApps).toHaveBeenCalledWith(
    sender,
    'iracing',
    [utilB],
    expect.objectContaining({ profileId: 'p-to' })
  )
})

// #876: the dialog and the switch read one plan. The diff used to count only
// what the incoming profile ADDED, while the switch started every app it
// enables that was not running, so two overlapping profiles asked about one
// start and performed four.
const util = (n: number) => ({ key: `customapp${n}`, path: `C:/Tools/Util${n}.exe` })

function switchBetween(from: { key: string; path: string }[], to: { key: string; path: string }[]) {
  buildNamedProfileLaunchEntries.mockImplementation((_gameKey: string, profileId: string) =>
    profileId === 'p-from' ? [GAME_ENTRY, ...from] : [GAME_ENTRY, ...to]
  )
}

const startedEntries = () => (launchProfileApps.mock.calls[0]?.[2] ?? []) as unknown[]

test('overlapping profiles, nothing running: the dialog counts every start the switch makes (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  switchBetween([util(1), util(2), util(3)], [util(1), util(2), util(3), util(4)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe']),
    succeeded: true
  })

  const diff = await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
  await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')

  expect(startedEntries()).toHaveLength(4)
  expect(counts(diff)).toEqual({ toStopCount: 0, toStartCount: 4 })
})

test('control: disjoint profiles, the dialog and the switch agree as before (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  switchBetween([util(1)], [util(2)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })

  const diff = await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
  await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )

  expect(counts(diff)).toEqual({ toStopCount: 1, toStartCount: 1 })
  expect(killProfileApps).toHaveBeenCalledWith('iracing', [util(1)], expect.anything())
  expect(startedEntries()).toEqual([util(2)])
})

// An app behind its own consent prompt, matched by game, slot and path, is
// about to start. Counting it as absent promised a start the launch then
// skipped, and a second prompt if it did not (#873).
test('an incoming app behind its own consent prompt counts as present, not as a start (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([], [util(1), util(2)])
  state.registerPendingElevatedHandoff(9101, {
    gameKey: 'iracing',
    appKey: 'customapp1',
    appPath: util(1).path,
    cancel: () => true
  })

  const diff = await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
  await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')

  expect(counts(diff)).toEqual({ toStopCount: 0, toStartCount: 1 })
  expect(startedEntries()).toEqual([util(2)])
})

test('control: a prompt for the same exe in another slot does not make an app present (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([], [util(1)])
  state.registerPendingElevatedHandoff(9102, {
    gameKey: 'iracing',
    appKey: 'customapp9',
    appPath: util(1).path,
    cancel: () => true
  })

  expect(
    counts(await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to'))
  ).toEqual({ toStopCount: 0, toStartCount: 1 })
})

test('a leaving app behind its own consent prompt counts as a stop (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [])
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1'])
  state.registerPendingElevatedHandoff(9103, {
    gameKey: 'iracing',
    appKey: 'customapp1',
    appPath: util(1).path,
    cancel: () => true
  })

  expect(
    counts(await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to'))
  ).toEqual({ toStopCount: 1, toStartCount: 0 })
})

// Found by the break-it review of #876. Counting a shared slot whose exe is
// missing as a start promised something the switch could never do, and when it
// was the only start the launch failed and the switch never committed.
test('a shared app whose exe is missing is not a start, and the switch still commits (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  switchBetween([util(1), util(2)], [util(1), util(2), util(3)])
  missingExeNames.add('util2.exe')
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe', 'util3.exe']),
    succeeded: true
  })

  const diff = await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
  const result = await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')

  expect(counts(diff)).toEqual({ toStopCount: 0, toStartCount: 0 })
  expect(launchProfileApps).not.toHaveBeenCalled()
  expect(result).toMatchObject({ success: true })
})

test('a missing exe still reaches the launch with a real start, so it is named as missing (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  switchBetween([], [util(2), util(3)])
  missingExeNames.add('util2.exe')

  const diff = await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
  await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to')

  expect(counts(diff)).toEqual({ toStopCount: 0, toStartCount: 1 })
  expect(startedEntries()).toEqual([util(2), util(3)])
})

// The kill is path-scoped, so a same-named exe at another path keeps running and
// is not replaced. Matching closed entries by image name counted it as a start.
test('a same-named exe at another path is not counted as replaced (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  const toolA = { key: 'customapp1', path: 'C:/A/tool.exe' }
  const toolB = { key: 'customapp2', path: 'D:/B/tool.exe' }
  switchBetween([toolA], [toolB])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'tool.exe']),
    succeeded: true
  })

  expect(
    counts(await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to'))
  ).toEqual({ toStopCount: 1, toStartCount: 0 })
})

// The switch cancels leaving prompts by slot. A slot whose path was edited in
// Settings while its prompt waits no longer matches the prompt's path, and the
// plan has to count what the switch cancels.
test('a leaving prompt counts by slot, even after its path was edited (#876)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [])
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1'])
  state.registerPendingElevatedHandoff(9104, {
    gameKey: 'iracing',
    appKey: 'customapp1',
    appPath: 'C:/Old/Util1.exe',
    cancel: () => true
  })

  expect(
    counts(await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to'))
  ).toEqual({ toStopCount: 1, toStartCount: 0 })
})

// #879: the dialog names every app it closes, cancels or starts, and the switch
// acts only on what the user confirmed there, matched by slot and path.
const idOf = (entry: { key: string; path: string }) =>
  `${entry.key} ${entry.path.toLowerCase().replace(/\\/g, '/')}`

test('the plan names what the switch closes, cancels and starts, with the ids it is confirmed by (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  appNames.customapp1 = 'Wheel Tool'
  switchBetween([SIMHUB_ENTRY, util(1), util(2)], [CREWCHIEF_ENTRY])
  getNamedProfileLeavingKeys.mockReturnValue(['simhub', 'customapp1', 'customapp2'])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'simhub.exe', 'util1.exe']),
    succeeded: true
  })
  state.registerPendingElevatedHandoff(9201, {
    gameKey: 'iracing',
    appKey: 'customapp2',
    appPath: util(2).path,
    cancel: () => true
  })

  await expect(
    handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
  ).resolves.toEqual({
    close: [
      { id: idOf(SIMHUB_ENTRY), name: 'SimHub' },
      { id: idOf(util(1)), name: 'Wheel Tool' }
    ],
    cancelPrompts: [{ id: idOf(util(2)), name: 'Util2' }],
    start: [{ id: idOf(CREWCHIEF_ENTRY), name: 'Crew Chief' }]
  })
})

test('the plan marks an app whose close Windows already refused (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  state.unclosedProcesses.set(state.getUnclosedProcessKey('iracing', util(1).path, 'util1.exe'), {
    path: util(1).path,
    name: 'Util1.exe',
    gameKey: 'iracing',
    error: 'Access is denied.',
    reason: 'access_denied',
    elevated: true
  })

  const plan = (await handlers['get-profile-switch-diff'](
    event,
    'iracing',
    'p-from',
    'p-to'
  )) as SwitchPreview

  expect(plan.close).toEqual([{ id: idOf(util(1)), name: 'Util1', elevated: true }])
})

// Decision 1: a switch that only starts apps does not ask, so it confirms
// nothing. If something to close turns up anyway, it closes nothing, prompts
// included, and says so once instead of asking again (decision 6).
test('a switch that asked nothing closes nothing when something would now close (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1), util(2)], [util(3)])
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1', 'customapp2'])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  const cancelled: string[] = []
  state.registerPendingElevatedHandoff(9202, {
    gameKey: 'iracing',
    appKey: 'customapp2',
    appPath: util(2).path,
    cancel: () => {
      cancelled.push('customapp2')
      return true
    }
  })

  const result = await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', [])

  expect(result).toMatchObject({
    success: false,
    changed: true,
    error: 'Something changed. Pick the profile again.'
  })
  expect(killProfileApps).not.toHaveBeenCalled()
  expect(cancelled).toEqual([])
  expect(launchProfileApps).not.toHaveBeenCalled()
})

test('an app that started after the dialog stops the switch before anything closes (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  switchBetween([util(1), util(2)], [util(3)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  const ids = await confirmedIds(handlers)
  // Started by hand while the dialog is open.
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe', 'util2.exe']),
    succeeded: true
  })

  const result = await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)

  expect(ids).toEqual([idOf(util(1))])
  expect(result).toMatchObject({ success: false, changed: true })
  expect(killProfileApps).not.toHaveBeenCalled()
  expect(launchProfileApps).not.toHaveBeenCalled()
})

test('control: an app that exited after the dialog is simply not closed (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  switchBetween([util(1), util(2)], [util(3)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe', 'util2.exe']),
    succeeded: true
  })
  const ids = await confirmedIds(handlers)
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })

  const result = await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)

  expect(ids).toEqual([idOf(util(1)), idOf(util(2))])
  expect(killProfileApps).toHaveBeenCalledWith('iracing', [util(1)], expect.anything())
  expect(result).toMatchObject({ success: true, closePhaseRan: true, closed: ['Util1'] })
})

// The dialog said the app was waiting for permission, and a Yes started it.
// Same slot, same path, so it is the app the user agreed to drop, and the
// switch closes it.
test('a prompt answered while the dialog is open: the switch closes the app it started (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [util(2)])
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1'])
  state.registerPendingElevatedHandoff(9203, {
    gameKey: 'iracing',
    appKey: 'customapp1',
    appPath: util(1).path,
    cancel: () => true
  })
  const ids = await confirmedIds(handlers)
  state.unregisterPendingElevatedHandoff(9203)
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })

  const result = await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)

  expect(ids).toEqual([idOf(util(1))])
  expect(killProfileApps).toHaveBeenCalledWith('iracing', [util(1)], expect.anything())
  expect(result).toMatchObject({ success: true, closed: ['Util1'] })
})

// A Yes landing while the switch reads the process list starts the app after
// the read, and the prompt is gone before the plan looks for it, so the plan
// sees the app neither running nor waiting. Acting on that would leave it
// running unasked, so the switch stops with nothing closed.
test('a prompt answered while the switch reads the process list stops it before anything closes (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [util(2)])
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1'])
  const cancelled: string[] = []
  state.registerPendingElevatedHandoff(9204, {
    gameKey: 'iracing',
    appKey: 'customapp1',
    appPath: util(1).path,
    cancel: () => {
      cancelled.push('customapp1')
      return true
    }
  })
  const ids = await confirmedIds(handlers)
  readRunningProcessNames.mockImplementationOnce(async () => {
    state.unregisterPendingElevatedHandoff(9204)
    return { processNames: new Set(['iracingui.exe']), succeeded: true }
  })

  const result = await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)

  expect(result).toMatchObject({ success: false, changed: true })
  expect(cancelled).toEqual([])
  expect(killProfileApps).not.toHaveBeenCalled()
  expect(launchProfileApps).not.toHaveBeenCalled()
})

// Decision 5: once the close phase has run, a failed start no longer stops the
// switch. The reply says the close phase ran, and names what happened.
test('the reply names what the switch closed, started and failed to start (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  appNames.customapp3 = 'Overlay'
  switchBetween([util(1)], [util(2), util(3)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  launchProfileApps.mockResolvedValue({
    success: false,
    error: 'Failed to launch Util3.exe: Windows denied permission to run it.',
    launchedCount: 1,
    skippedCount: 0,
    failedCount: 1,
    outcomes: [
      { key: 'customapp2', path: util(2).path, status: 'started' },
      {
        key: 'customapp3',
        path: util(3).path,
        status: 'failed',
        error: 'Windows denied permission to run it.'
      }
    ]
  })

  const result = await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )

  expect(result).toMatchObject({
    success: false,
    closePhaseRan: true,
    closed: ['Util1'],
    started: ['Util2'],
    failedToStart: [{ name: 'Overlay', error: 'Windows denied permission to run it.' }]
  })
})

test('an app the switch could not close is named, and not among the closed (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  appNames.customapp1 = 'Wheel Tool'
  switchBetween([util(1)], [])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  killProfileApps.mockResolvedValue({
    success: true,
    closedCount: 0,
    failedCount: 1,
    failures: [{ appName: 'Util1.exe', appPath: util(1).path, reason: 'access_denied' }]
  })

  const result = await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )

  expect(result).toMatchObject({
    success: true,
    closed: [],
    killFailures: [{ appName: 'Wheel Tool', appPath: util(1).path, reason: 'access_denied' }]
  })
})

// Break-it review of #879 and Codex on #1137: the kill acts on one path per
// image name, and an attempt can find nothing at its path. Calling either app
// closed would be false, so only the paths the kill counted as closed are named.
test('only apps the kill closed are named as closed (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const toolA = { key: 'customapp1', path: 'C:/A/tool.exe' }
  const toolB = { key: 'customapp2', path: 'D:/B/tool.exe' }
  appNames.customapp1 = 'Tool A'
  appNames.customapp2 = 'Tool B'
  switchBetween([toolA, toolB], [])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'tool.exe']),
    succeeded: true
  })
  killProfileApps.mockResolvedValue({
    success: true,
    closedCount: 1,
    failedCount: 0,
    failures: [],
    closedPaths: [toolA.path]
  })

  const result = await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )

  expect(result).toMatchObject({ success: true, closed: ['Tool A'] })
})

// The preview has the same blind spot the switch guards against: a prompt
// answered while it reads the process list leaves an app it sees neither
// running nor waiting. It says so, so the row asks main instead of taking the
// bare save, and main then sees the app (#879).
test('a prompt answered while the preview reads the process list is flagged (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [])
  getNamedProfileLeavingKeys.mockReturnValue(['customapp1'])
  state.registerPendingElevatedHandoff(9205, {
    gameKey: 'iracing',
    appKey: 'customapp1',
    appPath: util(1).path,
    cancel: () => true
  })
  readRunningProcessNames.mockImplementationOnce(async () => {
    state.unregisterPendingElevatedHandoff(9205)
    return { processNames: new Set(['iracingui.exe']), succeeded: true }
  })

  await expect(
    handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
  ).resolves.toEqual({ close: [], cancelPrompts: [], start: [], promptSettledDuringScan: true })
})

// Decision 3 hedges any app that may run as administrator. One that SimLauncher
// started through a consent prompt does, and closing it will fail the same way.
test('the plan marks an app SimLauncher started with administrator permission (#879)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  const { normalizePathForComparison } = await import('../../src/main/utils')
  state.adoptedCompanionOwners.set(normalizePathForComparison(util(1).path), {
    path: util(1).path,
    gameKey: 'iracing',
    seenRunning: true,
    startConfirmed: true
  })

  const plan = (await handlers['get-profile-switch-diff'](
    event,
    'iracing',
    'p-from',
    'p-to'
  )) as SwitchPreview

  expect(plan.close).toEqual([{ id: idOf(util(1)), name: 'Util1', elevated: true }])
})

// #987 criterion 4: the renderer reads main's launch state on mount, so a list
// remounted mid-launch starts from main's answer rather than from idle.
test("get-launch-state answers with main's launch state", async () => {
  const state = {
    revision: 7,
    launchingGameKey: 'iracing',
    launchingOrigin: 'user',
    settleUntil: null,
    settleGameKey: null,
    watchers: {}
  }
  getMainLaunchState.mockReturnValue(state)
  const handlers = await loadLaunchHandlers()

  expect(await handlers['get-launch-state'](event)).toEqual(state)
})

// #987 criterion 3, #840: between this handler's reply and the row's commit,
// the store still names the profile being left while the new one's apps run.
// The switch holds a claim for that span. It is taken right after the close
// phase, so it overlaps the switch's own registration and no gap opens when the
// sequence ends; it rides on every reply from then on; and the row gives it
// back through `release-profile-switch` on any exit that does not commit
// (`set-active-profile` releases it otherwise).
type SwitchReply = { switchClaim?: string; success?: boolean; cancelled?: boolean }

async function claimModule() {
  return import('../../src/main/processes/switchClaim')
}

test('switch-profile-apps hands out a claim that holds the game past its own sequence (#987)', async () => {
  const handlers = await loadLaunchHandlers()
  const claim = await claimModule()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [util(2)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })

  const result = (await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )) as SwitchReply

  expect(result).toMatchObject({ success: true, switchClaim: expect.any(String) })
  // The switch's own sequence has ended and unregistered; the claim is what
  // still holds the game until the row commits.
  expect(state.isLaunchActiveForGame('iracing')).toBe(false)
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)
  // The profile the running-apps scan judges the game by until then (#840).
  expect(claim.getProfileSwitchTargets().get('iracing')).toBe('p-to')
  expect(sender.once).toHaveBeenCalledWith('destroyed', expect.any(Function))
})

// Taken after the close phase and held through the incoming launch. Taken
// before it, a switch refused at its plan check would hold a claim with no
// reply to carry it; taken after the launch, the incoming apps would run with
// nothing but the controller holding the game.
test('the claim is taken after the close phase and held through the launch (#987)', async () => {
  const handlers = await loadLaunchHandlers()
  const claim = await claimModule()
  switchBetween([util(1)], [util(2)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  const seen: { phase: string; inFlight: boolean }[] = []
  killProfileApps.mockImplementation(async (_gameKey: string, entries: { path: string }[]) => {
    seen.push({ phase: 'close', inFlight: claim.isProfileSwitchInFlight('iracing') })
    return {
      success: true,
      closedCount: entries.length,
      failedCount: 0,
      failures: [],
      closedPaths: entries.map((entry) => entry.path)
    }
  })
  launchProfileApps.mockImplementation(async () => {
    seen.push({ phase: 'launch', inFlight: claim.isProfileSwitchInFlight('iracing') })
    return { success: true, launchedCount: 1, skippedCount: 0 }
  })

  await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )

  expect(seen).toEqual([
    { phase: 'close', inFlight: false },
    { phase: 'launch', inFlight: true }
  ])
})

test('a failed start phase still returns the claim, and release-profile-switch frees it (#987)', async () => {
  const handlers = await loadLaunchHandlers()
  const claim = await claimModule()
  switchBetween([util(1)], [util(2)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  launchProfileApps.mockResolvedValue({
    success: false,
    error: 'Failed to launch Util2.exe.',
    launchedCount: 0,
    skippedCount: 0,
    failedCount: 1
  })

  const result = (await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )) as SwitchReply

  expect(result).toMatchObject({ success: false, closePhaseRan: true })
  expect(result.switchClaim).toEqual(expect.any(String))
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)

  await handlers['release-profile-switch'](event, 'iracing', result.switchClaim)

  expect(claim.isProfileSwitchInFlight('iracing')).toBe(false)
})

// The row releases with the token it was given. A stale token, an unknown game
// or a malformed argument frees nothing: the IPC input is untrusted.
test('release-profile-switch frees only the claim its token names (#987)', async () => {
  const handlers = await loadLaunchHandlers()
  const claim = await claimModule()
  const token = claim.claimProfileSwitch('iracing', sender as unknown as WebContents, 'default')

  await handlers['release-profile-switch'](event, 'iracing', 'not-the-token')
  await handlers['release-profile-switch'](event, 'iracing')
  await handlers['release-profile-switch'](event, 'doom', token)
  await handlers['release-profile-switch'](event, 42, token)

  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)
})

// Close Apps during the switch: the reply is `cancelled`, nothing commits, and
// the row releases what it was handed. The claim is on the reply so it can.
test('a cancelled switch still carries its claim for the row to release (#987)', async () => {
  const handlers = await loadLaunchHandlers()
  const state = await import('../../src/main/processes/state')
  switchBetween([util(1)], [])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  killProfileApps.mockImplementation(async (_gameKey: string, entries: { path: string }[]) => {
    state.abortActiveLaunches('iracing')
    return {
      success: true,
      closedCount: entries.length,
      failedCount: 0,
      failures: [],
      closedPaths: entries.map((entry) => entry.path)
    }
  })

  const result = (await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    await confirmedIds(handlers)
  )) as SwitchReply

  expect(result).toMatchObject({ cancelled: true, switchClaim: expect.any(String) })
})

// Refused before anything closed: nothing moved and the row will not commit,
// so there is nothing to hold.
test('a switch refused before its close phase holds no claim (#987)', async () => {
  const handlers = await loadLaunchHandlers()
  const claim = await claimModule()
  switchBetween([util(1)], [util(2)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })

  // Confirmed nothing, while the plan would close Util1 (#879 decision 6).
  const changed = (await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    []
  )) as SwitchReply
  getLaunchSettleRefusal.mockReturnValue('Launch is settling. Try again in 4s.')
  const settling = (await handlers['switch-profile-apps'](
    event,
    'iracing',
    'p-from',
    'p-to',
    []
  )) as SwitchReply

  expect(changed).toMatchObject({ success: false, changed: true })
  expect(changed.switchClaim).toBeUndefined()
  expect(settling.switchClaim).toBeUndefined()
  expect(claim.isProfileSwitchInFlight()).toBe(false)
})

// A throw reaches the row as a rejected invoke that carries no token, so the
// row could never release this claim. The handler gives it back itself.
test('a switch that throws after its close phase releases its own claim (#987)', async () => {
  const handlers = await loadLaunchHandlers()
  const claim = await claimModule()
  switchBetween([util(1)], [util(2)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  const ids = await confirmedIds(handlers)
  launchProfileApps.mockRejectedValue(new Error('boom'))

  await expect(
    handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)
  ).rejects.toThrow('boom')

  expect(claim.isProfileSwitchInFlight('iracing')).toBe(false)
})

// #1178 (Astra on #1176): the game's active profile is the switch's from the
// switch's registration, not only from its claim, which comes after the close
// phase. `isProfileSwitchActive` has to answer true through the plan's process
// read and the close phase, hand over to the claim without a gap, and answer
// false again on every exit that leaves no claim. The scan's view (the claim)
// still starts after the close phase.
describe('a switch is active from its registration to its commit (#1178)', () => {
  test('through the process read, the close phase and the launch, then by its claim', async () => {
    const handlers = await loadLaunchHandlers()
    const claim = await claimModule()
    switchBetween([util(1)], [util(2)])
    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(['iracingui.exe', 'util1.exe']),
      succeeded: true
    })
    const ids = await confirmedIds(handlers)
    const seen: [phase: string, active: boolean, claimed: boolean][] = []
    const look = (phase: string) =>
      seen.push([
        phase,
        claim.isProfileSwitchActive('iracing'),
        claim.isProfileSwitchInFlight('iracing')
      ])
    readRunningProcessNames.mockImplementation(async () => {
      look('read')
      return { processNames: new Set(['iracingui.exe', 'util1.exe']), succeeded: true }
    })
    killProfileApps.mockImplementation(async (_gameKey: string, entries: { path: string }[]) => {
      look('close')
      return {
        success: true,
        closedCount: entries.length,
        failedCount: 0,
        failures: [],
        closedPaths: entries.map((entry) => entry.path)
      }
    })
    launchProfileApps.mockImplementation(async () => {
      look('launch')
      return { success: true, launchedCount: 1, skippedCount: 0 }
    })

    await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)
    look('replied')

    expect(seen[0]).toEqual(['read', true, false])
    expect(seen).toContainEqual(['close', true, false])
    expect(seen).toContainEqual(['launch', true, true])
    expect(seen.at(-1)).toEqual(['replied', true, true])
    expect(seen.every(([, active]) => active)).toBe(true)
  })

  test('and not after a refusal before its close phase', async () => {
    const handlers = await loadLaunchHandlers()
    const claim = await claimModule()
    switchBetween([util(1)], [util(2)])
    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(['iracingui.exe', 'util1.exe']),
      succeeded: true
    })

    // Confirmed nothing, while the plan would close Util1 (#879 decision 6).
    await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', [])

    expect(claim.isProfileSwitchActive('iracing')).toBe(false)
  })

  test.each([
    ['before its close phase', 'read'],
    ['after its close phase', 'launch']
  ])('and not after a throw %s', async (_label, where) => {
    const handlers = await loadLaunchHandlers()
    const claim = await claimModule()
    switchBetween([util(1)], [util(2)])
    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(['iracingui.exe', 'util1.exe']),
      succeeded: true
    })
    const ids = await confirmedIds(handlers)
    if (where === 'read') readRunningProcessNames.mockRejectedValue(new Error('boom'))
    else launchProfileApps.mockRejectedValue(new Error('boom'))

    await expect(
      handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)
    ).rejects.toThrow('boom')

    expect(claim.isProfileSwitchActive('iracing')).toBe(false)
  })
})

// The backstop counts from the reply. The switch's own sequence can take
// minutes (launch delays, consent prompts) and holds the game through its
// controller meanwhile; a clock started at the claim would release it the
// moment a long switch replied.
test('the backstop releases an abandoned claim 60 s after the reply, however long the switch ran (#987)', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const handlers = await loadLaunchHandlers()
  const claim = await claimModule()
  switchBetween([util(1)], [util(2)])
  readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['iracingui.exe', 'util1.exe']),
    succeeded: true
  })
  const ids = await confirmedIds(handlers)
  let finishLaunch!: (value: unknown) => void
  launchProfileApps.mockReturnValue(
    new Promise((resolve) => {
      finishLaunch = resolve
    })
  )

  const reply = handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)
  await vi.waitFor(() => expect(launchProfileApps).toHaveBeenCalled())
  vi.advanceTimersByTime(5 * 60_000)
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)

  finishLaunch({ success: true, launchedCount: 1, skippedCount: 0 })
  await reply
  vi.advanceTimersByTime(59_999)
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)

  vi.advanceTimersByTime(1)
  expect(claim.isProfileSwitchInFlight('iracing')).toBe(false)
})

// Astra on #1176. Between a switch's reply and its commit the row waits for its
// running-apps refresh, and a Launch clicked there used to start the profile
// the store still names, the one being left, while main judged the game by the
// incoming one (#840). The row's own guard is renderer state a remount resets,
// and a switch that only closes apps arms no settle window, so main refuses
// Launch and Relaunch missing apps for a game whose claim is held.
describe('while a switch holds its claim on the game (#840)', () => {
  test.each(['launch-profile', 'relaunch-missing-profile'])(
    '%s is refused and starts nothing',
    async (channel) => {
      const handlers = await loadLaunchHandlers()
      const claim = await claimModule()
      buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])
      claim.claimProfileSwitch('iracing', sender as unknown as WebContents, 'p-to')

      const reply = await handlers[channel](event, 'iracing')

      expect(reply).toEqual({ success: false, error: expect.stringMatching(/switch/i) })
      expect(registerActiveLaunch).not.toHaveBeenCalled()
      expect(launchProfileApps).not.toHaveBeenCalled()
      expect(claim.isProfileSwitchInFlight('iracing')).toBe(true)
    }
  )

  test.each(['launch-profile', 'relaunch-missing-profile'])(
    "another game's %s goes ahead",
    async (channel) => {
      const handlers = await loadLaunchHandlers()
      const claim = await claimModule()
      buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])
      claim.claimProfileSwitch('ac', sender as unknown as WebContents, 'p-to')

      await handlers[channel](event, 'iracing')

      expect(launchProfileApps).toHaveBeenCalled()
    }
  )

  // Astra on #1176: A to B still unfinished when A to C starts. The second
  // plan diffed against the stored A, so B's Util2 kept running beside C's
  // Util3. Refused at the entry, before anything is read, closed or started.
  test('a second switch of the game is refused before anything is closed', async () => {
    const handlers = await loadLaunchHandlers()
    const claim = await claimModule()
    switchBetween([util(1)], [util(3)])
    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(['iracingui.exe', 'util1.exe', 'util2.exe']),
      succeeded: true
    })
    const ids = await confirmedIds(handlers)
    claim.claimProfileSwitch('iracing', sender as unknown as WebContents, 'p-b')
    readRunningProcessNames.mockClear()

    const reply = await handlers['switch-profile-apps'](event, 'iracing', 'p-from', 'p-to', ids)

    expect(reply).toEqual({
      success: false,
      error: expect.stringMatching(/profile switch is still finishing/)
    })
    expect(readRunningProcessNames).not.toHaveBeenCalled()
    expect(registerActiveLaunch).not.toHaveBeenCalled()
    expect(killProfileApps).not.toHaveBeenCalled()
    expect(launchProfileApps).not.toHaveBeenCalled()
    expect(claim.getProfileSwitchTargets().get('iracing')).toBe('p-b')
  })

  test("another game's switch goes ahead", async () => {
    const handlers = await loadLaunchHandlers()
    const claim = await claimModule()
    switchBetween([util(1)], [util(2)])
    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(['iracingui.exe', 'util1.exe']),
      succeeded: true
    })
    claim.claimProfileSwitch('ac', sender as unknown as WebContents, 'p-b')

    const reply = await handlers['switch-profile-apps'](
      event,
      'iracing',
      'p-from',
      'p-to',
      await confirmedIds(handlers)
    )

    expect(reply).toMatchObject({ success: true })
    expect(killProfileApps).toHaveBeenCalled()
    expect(launchProfileApps).toHaveBeenCalled()
  })

  // Close Apps is how the user stops a switch, so it is never refused.
  test('Close Apps still closes the game', async () => {
    const handlers = await loadLaunchHandlers()
    const claim = await claimModule()
    claim.claimProfileSwitch('iracing', sender as unknown as WebContents, 'p-to')

    await handlers['kill-launched-apps'](event, 'iracing')

    expect(killLaunchedApps).toHaveBeenCalledWith('iracing')
  })

  test('Launch goes ahead once the claim has ended', async () => {
    const handlers = await loadLaunchHandlers()
    const claim = await claimModule()
    buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])
    const token = claim.claimProfileSwitch('iracing', sender as unknown as WebContents, 'p-to')
    claim.commitProfileSwitch('iracing', token)

    await handlers['launch-profile'](event, 'iracing')

    expect(launchProfileApps).toHaveBeenCalled()
  })
})

describe('Launch with apps that wait for the game (#987)', () => {
  const BASELINE = [{ name: 'iracingui.exe', processId: 5, sessionId: 1 }]
  const BASELINE_READ = {
    processNames: new Set(['iracingui.exe']),
    processes: BASELINE,
    succeeded: true
  }
  const BASELINE_FAILED =
    'Could not read running processes, so the apps that wait for the game will not start. Use Launch again.'

  // A profile whose Crew Chief waits for the game. The builder answers per
  // phase the way profiles.ts does; that rule is pinned in profiles.test.ts.
  function withWaitingApps(launchGroup = [GAME_ENTRY, SIMHUB_ENTRY]) {
    getActiveProfileForGame.mockReturnValue({ id: 'race', name: 'Race' })
    hasGameRunningUtilities.mockReturnValue(true)
    buildActiveProfileLaunchEntries.mockImplementation((_gameKey: string, phase?: string) =>
      phase === 'launch'
        ? launchGroup
        : phase === 'gameRunning'
          ? [CREWCHIEF_ENTRY]
          : [...launchGroup, CREWCHIEF_ENTRY]
    )
    readRunningProcessNames.mockResolvedValue(BASELINE_READ)
  }

  afterEach(() => {
    buildActiveProfileLaunchEntries.mockReset()
    buildNamedProfileLaunchEntries.mockReset()
    readRunningProcessNames.mockReset()
  })

  test('launch-profile starts only the with-Launch group when once-running apps exist', async () => {
    const handlers = await loadLaunchHandlers()
    withWaitingApps()

    const result = await handlers['launch-profile'](event, 'iracing')

    expect(launchProfileApps).toHaveBeenCalledTimes(1)
    const [launchSender, gameKey, entries, options] = launchProfileApps.mock.calls[0]
    expect([launchSender, gameKey, entries]).toEqual([
      sender,
      'iracing',
      [GAME_ENTRY, SIMHUB_ENTRY]
    ])
    // Its own controller, registered before the baseline read, so Close Apps
    // during the read has something to abort.
    const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
    expect(options).toEqual({ controller })
    expect(unregisterActiveLaunch).toHaveBeenCalledWith('iracing', controller)
    // The baseline is read before anything starts, so a game this launch
    // starts itself is a new instance to the watcher.
    expect(invalidateProcessNameCache).toHaveBeenCalled()
    expect(readRunningProcessNames.mock.invocationCallOrder[0]).toBeLessThan(
      launchProfileApps.mock.invocationCallOrder[0]
    )
    expect(armLaunchWatcher).toHaveBeenCalledWith('iracing', BASELINE)
    expect(result).toMatchObject({ success: true, waiting: true })
  })

  test('launch-profile with only once-running apps returns waiting', async () => {
    const handlers = await loadLaunchHandlers()
    withWaitingApps([])

    const result = await handlers['launch-profile'](event, 'iracing')

    expect(launchProfileApps).not.toHaveBeenCalled()
    expect(armLaunchWatcher).toHaveBeenCalledWith('iracing', BASELINE)
    expect(result).toMatchObject({
      success: true,
      waiting: true,
      message: 'Waiting for the game.',
      launchedCount: 0
    })
    const controller = registerActiveLaunch.mock.results[0]!.value as AbortController
    expect(unregisterActiveLaunch).toHaveBeenCalledWith('iracing', controller)
  })

  test('a profile without once-running apps launches exactly as before', async () => {
    const handlers = await loadLaunchHandlers()
    getActiveProfileForGame.mockReturnValue({ id: 'race', name: 'Race' })
    buildActiveProfileLaunchEntries.mockReturnValue([GAME_ENTRY, SIMHUB_ENTRY])

    await handlers['launch-profile'](event, 'iracing')

    expect(launchProfileApps.mock.calls).toEqual([[sender, 'iracing', [GAME_ENTRY, SIMHUB_ENTRY]]])
    expect(readRunningProcessNames).not.toHaveBeenCalled()
    expect(registerActiveLaunch).not.toHaveBeenCalled()
    expect(armLaunchWatcher).not.toHaveBeenCalled()
  })

  test('relaunch-missing includes once-running entries only in a session', async () => {
    const handlers = await loadLaunchHandlers()
    withWaitingApps()
    readRunningProcessNames.mockResolvedValue({ processNames: new Set(), succeeded: true })

    await handlers['relaunch-missing-profile'](event, 'iracing')
    expect(launchProfileApps.mock.calls[0][2]).toEqual([GAME_ENTRY, SIMHUB_ENTRY])

    isGameWatcherInSession.mockReturnValue(true)
    await handlers['relaunch-missing-profile'](event, 'iracing')
    expect(launchProfileApps.mock.calls[1][2]).toEqual([GAME_ENTRY, SIMHUB_ENTRY, CREWCHIEF_ENTRY])
  })

  test('a failed baseline read at Launch refuses to arm and reports it', async () => {
    const handlers = await loadLaunchHandlers()
    withWaitingApps()
    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(),
      processes: [],
      succeeded: false
    })
    launchProfileApps.mockResolvedValue({
      success: true,
      launchedCount: 2,
      skippedCount: 0,
      warning: 'One app asked for permission.'
    })

    const result = await handlers['launch-profile'](event, 'iracing')

    // The with-Launch group still starts; only the wait is given up.
    expect(launchProfileApps).toHaveBeenCalledTimes(1)
    expect(armLaunchWatcher).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      success: true,
      warning: `One app asked for permission. ${BASELINE_FAILED}`
    })
    expect(result).not.toHaveProperty('waiting')
  })

  test('a watcher that cannot arm says why, and the with-Launch group still starts', async () => {
    const handlers = await loadLaunchHandlers()
    withWaitingApps()
    const warning = 'Turn on "Watch what\'s running" to start apps when the game is detected.'
    armLaunchWatcher.mockReturnValue({ armed: false, reason: 'process tracking is off', warning })

    const result = await handlers['launch-profile'](event, 'iracing')

    expect(launchProfileApps).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ success: true, warning })

    // With nothing to start now, the reason is the reply.
    withWaitingApps([])
    await expect(handlers['launch-profile'](event, 'iracing')).resolves.toMatchObject({
      success: false,
      error: warning
    })
  })

  // The renderer shows only `error` when a launch failed (CodeRabbit on #1189).
  test('a failed launch says in its error why nothing will wait for the game', async () => {
    const handlers = await loadLaunchHandlers()
    withWaitingApps()
    launchProfileApps.mockResolvedValue({
      success: false,
      error: 'Failed to launch SimHub.exe: spawn EACCES',
      launchedCount: 1,
      skippedCount: 0,
      failedCount: 1
    })
    const warning = 'Turn on "Watch what\'s running" to start apps when the game is detected.'
    armLaunchWatcher.mockReturnValue({ armed: false, reason: 'process tracking is off', warning })

    await expect(handlers['launch-profile'](event, 'iracing')).resolves.toMatchObject({
      success: false,
      error: `Failed to launch SimHub.exe: spawn EACCES. ${warning}`
    })

    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(),
      processes: [],
      succeeded: false
    })
    await expect(handlers['launch-profile'](event, 'iracing')).resolves.toMatchObject({
      success: false,
      error: `Failed to launch SimHub.exe: spawn EACCES. ${BASELINE_FAILED}`
    })
  })

  test('Close Apps during the baseline read leaves nothing waiting', async () => {
    const handlers = await loadLaunchHandlers()
    const { abortActiveLaunches } = await import('../../src/main/processes/state')
    withWaitingApps([])
    // What killLaunchedApps does first: tell the signal, then abort the launch.
    readRunningProcessNames.mockImplementation(async () => {
      closeAppsEpoch += 1
      abortActiveLaunches('iracing')
      return BASELINE_READ
    })

    const result = await handlers['launch-profile'](event, 'iracing')

    expect(armLaunchWatcher).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: false, cancelled: true })
  })

  test('a Launch refused at the gate neither reads nor arms', async () => {
    const handlers = await loadLaunchHandlers()
    withWaitingApps()
    isAnyLaunchActive.mockReturnValue(true)

    await expect(handlers['launch-profile'](event, 'iracing')).resolves.toMatchObject({
      success: false,
      error: 'Another profile is already launching.'
    })
    expect(registerActiveLaunch).not.toHaveBeenCalled()
    expect(launchProfileApps).not.toHaveBeenCalled()
    expect(armLaunchWatcher).not.toHaveBeenCalled()
  })

  test('a profile switch outside a race does not start the incoming waiting apps', async () => {
    const handlers = await loadLaunchHandlers()
    buildNamedProfileLaunchEntries.mockImplementation(
      (_gameKey: string, profileId: string, phase?: string) =>
        profileId === 'p-from' || phase === 'launch'
          ? [GAME_ENTRY, SIMHUB_ENTRY]
          : [GAME_ENTRY, SIMHUB_ENTRY, CREWCHIEF_ENTRY]
    )
    readRunningProcessNames.mockResolvedValue({
      processNames: new Set(['iracingui.exe', 'simhub.exe']),
      succeeded: true
    })

    const outside = await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
    expect(counts(outside)).toEqual({ toStopCount: 0, toStartCount: 0 })

    isGameWatcherInSession.mockReturnValue(true)
    const inRace = await handlers['get-profile-switch-diff'](event, 'iracing', 'p-from', 'p-to')
    expect(counts(inRace)).toEqual({ toStopCount: 0, toStartCount: 1 })
  })
})
