import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// #987 the game watcher. Every test drives `observeForWatchers` directly with a
// raw process read, as the running-apps poll does: the watcher has no polling
// of its own. The real profile resolution, launch registry, launch state, switch
// claims and Close Apps signal run underneath; only the process reads, the
// launch itself and the store are stand-ins.

const readRunningProcessNamesMock = vi.fn()
const invalidateProcessNameCacheMock = vi.fn()
const launchProfileAppsMock = vi.fn()
const sendMock = vi.fn()
const sender = { isDestroyed: () => false }
let windowOpen = true

const storeData: Record<string, unknown> = {}

const CM = 'C:/Games/Content Manager/Content Manager.exe'
const STUB = 'C:/Games/Stub/launcher.exe'
const VR = 'C:/Tools/VR.exe'
const CREW_CHIEF = 'C:/Tools/CrewChief.exe'
const OVERLAY = 'C:/Tools/Overlay.exe'

const STARTED = { success: true, message: 'Started 1 app.', launchedCount: 1, skippedCount: 0 }

interface Proc {
  name: string
  processId: number
  sessionId: number
}

const proc = (name: string, processId: number, sessionId = 1): Proc => ({
  name,
  processId,
  sessionId
})
const CM_PROC = proc('content manager.exe', 100)
const acs = (processId: number, sessionId = 1) => proc('acs.exe', processId, sessionId)

function read(...processes: Proc[]) {
  return { processNames: new Set(processes.map((p) => p.name)), processes, succeeded: true }
}
const FAILED = { processNames: new Set<string>(), processes: [], succeeded: false }

// A profile with one app that starts with Launch (VR) and one that waits for
// the game (Crew Chief), and `acs.exe` as the game's own process behind
// Content Manager.
function acProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 'race',
    name: 'Race',
    trackedProcessPaths: ['acs.exe'],
    utilities: [
      { id: 'customapp1', enabled: true },
      { id: 'customapp2', enabled: true, startWhen: 'gameRunning' }
    ],
    ...overrides
  }
}

function configure(
  opts: {
    gamePath?: string
    profile?: Record<string, unknown>
    otherGames?: Record<string, string>
    waitingAppPath?: string
  } = {}
) {
  storeData.gamePaths = { ac: opts.gamePath ?? CM, ...opts.otherGames }
  storeData.profiles = { ac: { activeProfileId: 'race', profiles: [opts.profile ?? acProfile()] } }
  storeData.appPaths = { customapp1: VR, customapp2: opts.waitingAppPath ?? CREW_CHIEF }
  storeData.customSlots = 2
}

function mockModule(ids: string[], factory: Record<string, unknown>) {
  ids.forEach((id) => vi.doMock(id, () => factory))
}
const processModuleIds = (name: string) => [
  `./${name}`,
  `/src/main/processes/${name}.ts`,
  `../../src/main/processes/${name}`,
  `../../src/main/processes/${name}.ts`
]
const mainModuleIds = (name: string) => [
  `../${name}`,
  `/src/main/${name}.ts`,
  `../../src/main/${name}`,
  `../../src/main/${name}.ts`
]

async function loadModules() {
  const watcher = await import('../../src/main/processes/gameWatcher')
  const state = await import('../../src/main/processes/state')
  const launchState = await import('../../src/main/processes/launchState')
  const signal = await import('../../src/main/processes/closeAppsSignal')
  const claims = await import('../../src/main/processes/switchClaim')
  return { watcher, state, launchState, signal, claims }
}

let loaded: Awaited<ReturnType<typeof loadModules>>
const stops: (() => void)[] = []

async function load() {
  // Every .exe exists, so the configured paths pass isValidExePath.
  vi.doMock('fs', () => ({
    default: {
      existsSync: (filePath: unknown) => typeof filePath === 'string' && /\.exe$/i.test(filePath)
    }
  }))
  mockModule(processModuleIds('tasklist'), {
    readRunningProcessNames: readRunningProcessNamesMock,
    invalidateProcessNameCache: invalidateProcessNameCacheMock
  })
  // The real launch would spawn. The lock check is a copy of spawn.ts'
  // `isLaunchLockBusy` over the real registries, minus `activeLaunches`, which
  // a sequence only fills while its controller is registered anyway. Its
  // composition is pinned against the real one in processes.test.ts.
  mockModule(processModuleIds('spawn'), {
    launchProfileApps: launchProfileAppsMock,
    isLaunchLockBusy: () =>
      loaded.state.hasOtherActiveLaunchControllers() ||
      loaded.claims.isProfileSwitchInFlight() ||
      loaded.launchState.getLaunchSettleUntil() > Date.now()
  })
  // The tests call the observer themselves.
  mockModule(processModuleIds('running'), { registerProcessScanObserver: vi.fn() })
  mockModule(mainModuleIds('store'), {
    store: { get: (key: string) => storeData[key] },
    getStoredStringRecord: (key: string) => {
      const value = storeData[key]
      return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, string>)
        : {}
    }
  })
  mockModule(mainModuleIds('errorLog'), { writeAppErrorLog: vi.fn(), writeMainErrorLog: vi.fn() })

  loaded = await loadModules()
  stops.push(
    loaded.watcher.initGameWatcher({
      getSender: () => (windowOpen ? (sender as never) : null),
      send: sendMock
    })
  )
  return loaded
}

// Lets a start the observer queued run to its end: every await in it is on a
// resolved mock, and a macrotask runs after all of them.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * One scan of the poll. The start's own fresh re-check reads `recheck`, which
 * by default sees the same processes as the scan.
 */
async function scan(processes: Proc[], recheck: () => unknown = () => read(...processes)) {
  readRunningProcessNamesMock.mockImplementation(async () => recheck())
  loaded.watcher.observeForWatchers(read(...processes))
  await settle()
}

const phaseOf = (gameKey = 'ac') => loaded.launchState.getMainLaunchState().watchers[gameKey]

beforeEach(() => {
  Object.keys(storeData).forEach((key) => delete storeData[key])
  configure()
  windowOpen = true
  readRunningProcessNamesMock.mockReset()
  invalidateProcessNameCacheMock.mockReset()
  launchProfileAppsMock.mockReset()
  launchProfileAppsMock.mockResolvedValue(STARTED)
  sendMock.mockReset()
})

afterEach(() => {
  // Ends every watch and unsubscribes from Close Apps. The watcher has no timer
  // of its own; this is what would otherwise outlive the test.
  stops.splice(0).forEach((stop) => stop())
  vi.restoreAllMocks()
  vi.resetModules()
  vi.doUnmock('fs')
})

describe('findNewInstances', () => {
  test('findNewInstances ignores session 0 rows', async () => {
    const { watcher } = await load()

    const result = watcher.findNewInstances([acs(10, 0), acs(11)], new Set(['acs.exe']), new Set())

    expect(result.newPids).toEqual([11])
    expect([...result.livePids]).toEqual([11])
  })

  test('findNewInstances treats a reused PID as new once it left the baseline', async () => {
    const { watcher } = await load()
    const names = new Set(['acs.exe'])

    expect(watcher.findNewInstances([acs(10)], names, new Set([10])).newPids).toEqual([])
    // PID 10 exits; the caller prunes its baseline to what is live.
    const { livePids } = watcher.findNewInstances([], names, new Set([10]))
    const pruned = new Set([10].filter((pid) => livePids.has(pid)))
    expect(watcher.findNewInstances([acs(10)], names, pruned).newPids).toEqual([10])

    // The watcher does that pruning itself.
    watcher.armLaunchWatcher('ac', [acs(10)])
    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
    await scan([CM_PROC])
    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  })
})

test('a stale acs.exe already running at Launch does not start the waiting apps', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC, acs(10)])
  await scan([CM_PROC, acs(10)])
  await scan([CM_PROC, acs(10)])

  expect(launchProfileAppsMock).not.toHaveBeenCalled()
  expect(phaseOf()).toEqual({ origin: 'launch', phase: 'waiting' })
})

// The process list carries names and PIDs, no paths: another install's acs.exe
// running at Launch is told apart by its PID being in the baseline.
test('a same-named process from another path present at Launch does not start the waiting apps', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [acs(20)])
  await scan([CM_PROC, acs(20)])
  expect(launchProfileAppsMock).not.toHaveBeenCalled()

  await scan([CM_PROC, acs(20), acs(30)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('a new acs.exe PID starts only the once-running entries', async () => {
  const { watcher } = await load()

  expect(watcher.armLaunchWatcher('ac', [CM_PROC])).toEqual({ armed: true })
  expect(phaseOf()).toEqual({ origin: 'launch', phase: 'waiting' })
  await scan([CM_PROC, acs(10)])

  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  const [launchSender, gameKey, entries, options] = launchProfileAppsMock.mock.calls[0]
  expect(launchSender).toBe(sender)
  expect(gameKey).toBe('ac')
  expect(entries).toEqual([{ key: 'customapp2', path: CREW_CHIEF }])
  expect(options).toEqual({ controller: expect.any(AbortController) })
  // Read fresh right before the start, not off the scan that queued it.
  expect(invalidateProcessNameCacheMock).toHaveBeenCalled()
  expect(sendMock).toHaveBeenCalledWith('game-watcher-launch-result', {
    gameKey: 'ac',
    result: STARTED
  })
  expect(phaseOf()).toEqual({ origin: 'launch', phase: 'inSession' })
  expect(watcher.isGameWatcherInSession('ac')).toBe(true)

  // The same race on later scans starts nothing again.
  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('a failed scan is no observation', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([CM_PROC])
  // Not the launcher closing, and not a new process.
  watcher.observeForWatchers(FAILED)
  await settle()
  expect(watcher.isGameWatcherArmed('ac')).toBe(true)
  expect(launchProfileAppsMock).not.toHaveBeenCalled()

  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)

  // Not the race ending either, so the same race does not start twice.
  watcher.observeForWatchers(FAILED)
  await settle()
  expect(watcher.isGameWatcherInSession('ac')).toBe(true)
  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('a failed re-check read leaves the start queued for the next scan', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)], () => FAILED)
  expect(launchProfileAppsMock).not.toHaveBeenCalled()
  expect(phaseOf()?.phase).toBe('queued')

  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('the short launch keeps the session evidence', async () => {
  const { watcher, state, launchState } = await load()
  state.gamesSeenRunning.set('ac', {
    since: 1,
    exeNames: new Set(['content manager.exe', 'acs.exe'])
  })
  let during: unknown
  launchProfileAppsMock.mockImplementation(async () => {
    const { launchingGameKey, launchingOrigin } = launchState.getMainLaunchState()
    during = { evidence: state.gamesSeenRunning.has('ac'), launchingGameKey, launchingOrigin }
    return STARTED
  })

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)])

  expect(during).toEqual({ evidence: true, launchingGameKey: 'ac', launchingOrigin: 'watcher' })
  expect(state.gamesSeenRunning.has('ac')).toBe(true)
  expect(launchState.getMainLaunchState().launchingGameKey).toBeNull()

  // Control: a user's launch still drops it, so the assertions above can fail.
  const controller = state.registerActiveLaunch('ac')
  expect(state.gamesSeenRunning.has('ac')).toBe(false)
  state.unregisterActiveLaunch('ac', controller)
})

describe('the watcher queues for the launch lock', () => {
  // The same wait for a close of the same game's apps (#987). The integration
  // suite covers one that is already running when the race is seen; this one
  // begins under the watcher's own read.
  test('a close that begins during the re-check holds the start back until it ends', async () => {
    const { watcher, signal } = await load()
    watcher.armLaunchWatcher('ac', [CM_PROC])
    let endClose = () => {}

    await scan([CM_PROC, acs(200)], () => {
      endClose = signal.beginClose('ac')
      return read(CM_PROC, acs(200))
    })
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
    expect(phaseOf()).toMatchObject({ phase: 'queued' })

    endClose()
    await scan([CM_PROC, acs(200)])
    expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(phaseOf()).toMatchObject({ phase: 'inSession' })
  })

  test('the watcher queues while another game is launching and starts after it', async () => {
    const { watcher, state } = await load()
    watcher.armLaunchWatcher('ac', [CM_PROC])
    const other = state.registerActiveLaunch('iracing')

    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
    expect(phaseOf()?.phase).toBe('queued')

    state.unregisterActiveLaunch('iracing', other)
    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  test('the watcher queues while a profile switch is in flight', async () => {
    const { watcher, claims } = await load()
    watcher.armLaunchWatcher('ac', [CM_PROC])
    const token = claims.claimProfileSwitch('iracing', { id: 7, once: vi.fn() } as never, 'p2')

    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
    expect(phaseOf()?.phase).toBe('queued')

    claims.releaseProfileSwitch('iracing', token)
    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  test('the watcher queues during the settle window', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const { watcher, launchState } = await load()
    watcher.armLaunchWatcher('ac', [CM_PROC])
    launchState.armLaunchSettle('ac', 1_000_000 + 10_000)

    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
    expect(phaseOf()?.phase).toBe('queued')

    now.mockReturnValue(1_000_000 + 10_001)
    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  })

  test('the start waits for a window to report through', async () => {
    const { watcher } = await load()
    watcher.armLaunchWatcher('ac', [CM_PROC])
    windowOpen = false

    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
    expect(phaseOf()?.phase).toBe('queued')

    windowOpen = true
    await scan([CM_PROC, acs(10)])
    expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  })
})

test('the re-check refuses when the game exited between the scan and the start', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)], () => read(CM_PROC))

  expect(launchProfileAppsMock).not.toHaveBeenCalled()
  expect(phaseOf()?.phase).toBe('waiting')

  await scan([CM_PROC, acs(11)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('the re-check refuses when Close Apps ran between the scan and the start', async () => {
  const { watcher, signal } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)], () => {
    signal.notifyCloseAppsRequested('ac')
    return read(CM_PROC, acs(10))
  })

  expect(launchProfileAppsMock).not.toHaveBeenCalled()
  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
})

test('a profile edit while waiting re-arms with a fresh baseline and does not disarm', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  // The waiting app is pointed at another exe while Content Manager is open.
  configure({ waitingAppPath: OVERLAY })
  // Decision 8 taken literally: the fresh baseline holds what runs when the
  // edit is first seen, so a race already running then starts nothing.
  await scan([CM_PROC, acs(10)])
  expect(watcher.isGameWatcherArmed('ac')).toBe(true)
  expect(phaseOf()?.phase).toBe('waiting')
  expect(launchProfileAppsMock).not.toHaveBeenCalled()

  await scan([CM_PROC])
  await scan([CM_PROC, acs(11)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  expect(launchProfileAppsMock.mock.calls[0][2]).toEqual([{ key: 'customapp2', path: OVERLAY }])
})

test('two races in one launcher session start the group twice', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)

  await scan([CM_PROC])
  expect(watcher.isGameWatcherArmed('ac')).toBe(true)
  expect(phaseOf()?.phase).toBe('waiting')

  await scan([CM_PROC, acs(11)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(2)
})

test('the launcher closing outside a race ends the wait and never starts the group', async () => {
  const { watcher, launchState } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([CM_PROC])
  await scan([])

  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  expect(launchState.getMainLaunchState().watchers).toEqual({})
  await scan([acs(10)])
  expect(launchProfileAppsMock).not.toHaveBeenCalled()
})

test('the launcher closing during a race does not end the session', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([CM_PROC])
  await scan([CM_PROC, acs(10)])
  await scan([acs(10)])

  expect(watcher.isGameWatcherArmed('ac')).toBe(true)
  expect(watcher.isGameWatcherInSession('ac')).toBe(true)
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

// Codex on #1189: the launcher seen for the first time in the scan that also
// sees the race used to go unrecorded, so its closing during that race never
// ended the wait.
test('a launcher first seen beside the race still ends the wait when it closes during it', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  // Content Manager closes during the race, then the race ends.
  await scan([acs(10)])
  expect(watcher.isGameWatcherInSession('ac')).toBe(true)
  await scan([])

  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  expect(watcher.describeGameWatchers().lastDisarmReasons).toEqual({ ac: 'the launcher closed' })
  // A game started later on its own belongs to no Launch.
  await scan([acs(11)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

// CodeRabbit on #1189: Content Manager is open before Launch and closes while the
// with-Launch apps start, so no scan ever sees it.
test('a launcher running before Launch ends the wait even when no scan saw it', async () => {
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([])

  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  expect(watcher.describeGameWatchers().lastDisarmReasons).toEqual({ ac: 'the launcher closed' })
})

test('a stub hand-off is not read as the launcher closing', async () => {
  configure({ gamePath: STUB, profile: acProfile({ trackedProcessPaths: ['game.exe'] }) })
  const { watcher, state } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([proc('launcher.exe', 50)])
  // The stub exited seconds after Launch, which spawn.ts records as this.
  state.processNameMismatchWarnings.set(STUB.toLowerCase(), {
    path: STUB,
    name: 'launcher.exe',
    gameKey: 'ac',
    isGame: true,
    warning: 'launcher.exe exited right after launch.'
  })
  await scan([])
  expect(watcher.isGameWatcherArmed('ac')).toBe(true)

  await scan([proc('game.exe', 60)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('Close Apps while waiting ends a launch-origin wait', async () => {
  const { watcher, signal } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  signal.notifyCloseAppsRequested('iracing')
  expect(watcher.isGameWatcherArmed('ac')).toBe(true)
  signal.notifyCloseAppsRequested('ac')
  expect(watcher.isGameWatcherArmed('ac')).toBe(false)

  // The tray's Close Apps names no game and reaches every one.
  watcher.armLaunchWatcher('ac', [CM_PROC])
  signal.notifyCloseAppsRequested()
  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
})

test('Close Apps during a race does not restart the group on the next scan; a new acs.exe PID does', async () => {
  const { watcher, signal } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)

  signal.notifyCloseAppsRequested('ac')
  await scan([CM_PROC, acs(10)])
  await scan([CM_PROC, acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  expect(watcher.isGameWatcherArmed('ac')).toBe(true)
  expect(phaseOf()?.phase).toBe('waiting')

  await scan([CM_PROC])
  await scan([CM_PROC, acs(11)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(2)
})

// CodeRabbit on #1189: the closed race ends and the next one starts before the
// scan that follows Close Apps. Only the closed race is suppressed.
test('Close Apps does not swallow a race that replaced the closed one before the next scan', async () => {
  const { watcher, signal } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)])
  signal.notifyCloseAppsRequested('ac')
  await scan([CM_PROC, acs(11)])

  expect(launchProfileAppsMock).toHaveBeenCalledTimes(2)
  expect(watcher.isGameWatcherInSession('ac')).toBe(true)
})

test('a second process joining the closed race does not count as a new one', async () => {
  const { watcher, signal } = await load()

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)])
  signal.notifyCloseAppsRequested('ac')
  await scan([CM_PROC, acs(10), acs(11)])
  await scan([CM_PROC, acs(11)])

  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  expect(phaseOf()?.phase).toBe('waiting')
})

// CodeRabbit on #1189: with no launcher in front of the game, nothing else would
// ever end this watch, and a game started later on its own would start the apps.
test('Close Apps during a race of a game started directly ends the watch', async () => {
  configure({ gamePath: 'C:/Games/AC/acs.exe', profile: acProfile({ trackedProcessPaths: [] }) })
  const { watcher, signal } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([acs(10)])
  signal.notifyCloseAppsRequested('ac')
  await scan([acs(10)])
  await scan([])

  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  await scan([acs(11)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('that watch ends even when the game was restarted before the next scan', async () => {
  configure({ gamePath: 'C:/Games/AC/acs.exe', profile: acProfile({ trackedProcessPaths: [] }) })
  const { watcher, signal } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([acs(10)])
  signal.notifyCloseAppsRequested('ac')
  await scan([acs(11)])

  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
})

test('Close Apps during the short launch does not restart the group either', async () => {
  const { watcher, signal } = await load()
  launchProfileAppsMock.mockImplementationOnce(async () => {
    signal.notifyCloseAppsRequested('ac')
    return { success: false, cancelled: true, launchedCount: 0, skippedCount: 0 }
  })

  watcher.armLaunchWatcher('ac', [CM_PROC])
  await scan([CM_PROC, acs(10)])
  await scan([CM_PROC, acs(10)])

  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
  expect(phaseOf()?.phase).toBe('waiting')
})

test('a contested own-process name refuses to arm', async () => {
  configure({ otherGames: { acevo: 'C:/Games/Other/acs.exe' } })
  const { watcher, launchState } = await load()

  expect(watcher.armLaunchWatcher('ac', [])).toMatchObject({
    armed: false,
    warning: expect.stringContaining('another game uses the same executable')
  })
  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  expect(launchState.getMainLaunchState().watchers).toEqual({})
})

test('an own-process name shared with a companion refuses to arm (#357)', async () => {
  configure({ profile: acProfile({ trackedProcessPaths: ['acs.exe', VR] }) })
  const { watcher } = await load()

  expect(watcher.armLaunchWatcher('ac', [])).toMatchObject({
    armed: false,
    warning: expect.stringContaining('vr.exe is both a companion app')
  })
  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
})

test('a game started directly ends the watch when it exits', async () => {
  configure({ gamePath: 'C:/Games/AC/acs.exe', profile: acProfile({ trackedProcessPaths: [] }) })
  const { watcher } = await load()

  watcher.armLaunchWatcher('ac', [])
  await scan([acs(10)])
  expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)

  await scan([])
  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  expect(watcher.describeGameWatchers().lastDisarmReasons).toEqual({ ac: 'the game exited' })
})

test('tracking off refuses to arm, and turning it off while waiting ends the watch', async () => {
  configure({ profile: acProfile({ trackingEnabled: false }) })
  const { watcher } = await load()

  expect(watcher.armLaunchWatcher('ac', [])).toEqual({
    armed: false,
    reason: 'process tracking is off',
    warning: 'Turn on "Watch what\'s running" to start apps when the game is detected.'
  })

  configure()
  expect(watcher.armLaunchWatcher('ac', [])).toEqual({ armed: true })
  configure({ profile: acProfile({ trackingEnabled: false }) })
  await scan([CM_PROC, acs(10)])
  expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  expect(launchProfileAppsMock).not.toHaveBeenCalled()
})

// Codex on #1189: a Launch of a profile without apps that wait for the game arms
// no watcher, so a switch into one that has them found nothing to re-arm.
describe('a switch while the Launch is live', () => {
  const plainProfile = () =>
    acProfile({ id: 'plain', name: 'Plain', utilities: [{ id: 'customapp1', enabled: true }] })
  const setActiveProfile = (activeProfileId: string) => {
    storeData.profiles = { ac: { activeProfileId, profiles: [plainProfile(), acProfile()] } }
  }
  // What spawn.ts records for the game path SimLauncher started, until a scan
  // sees it stop.
  const launchedGamePath = (state: Awaited<ReturnType<typeof load>>['state'], gamePath = CM) =>
    state.runningProcesses.set(`ac ${gamePath}`, {
      process: {} as never,
      path: gamePath,
      name: gamePath.split('/').pop() ?? gamePath,
      gameKey: 'ac',
      isGame: true
    })

  test('a switch into a profile with waiting apps arms the watch Launch did not', async () => {
    setActiveProfile('plain')
    const { watcher, state } = await load()
    launchedGamePath(state)
    await scan([CM_PROC])
    expect(watcher.isGameWatcherArmed('ac')).toBe(false)

    setActiveProfile('race')
    // The race running when the switch lands does not count, as a stale
    // process at Launch does not.
    await scan([CM_PROC, acs(10)])
    expect(phaseOf()).toEqual({ origin: 'launch', phase: 'waiting' })
    expect(launchProfileAppsMock).not.toHaveBeenCalled()

    await scan([CM_PROC])
    await scan([CM_PROC, acs(11)])
    expect(launchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(launchProfileAppsMock.mock.calls[0][2]).toEqual([
      { key: 'customapp2', path: CREW_CHIEF }
    ])

    // It ends with Content Manager, like the wait a Launch arms.
    await scan([CM_PROC])
    await scan([])
    expect(watcher.isGameWatcherArmed('ac')).toBe(false)
  })

  test('control: a game SimLauncher did not launch gets no watch from a switch (PR 7)', async () => {
    setActiveProfile('plain')
    const { watcher } = await load()
    await scan([CM_PROC])

    setActiveProfile('race')
    await scan([CM_PROC])
    await scan([CM_PROC, acs(10)])

    expect(watcher.isGameWatcherArmed('ac')).toBe(false)
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
  })

  test('control: a game started directly gets no watch from a switch', async () => {
    const ACS = 'C:/Games/AC/acs.exe'
    configure({ gamePath: ACS })
    setActiveProfile('plain')
    const { watcher, state } = await load()
    launchedGamePath(state, ACS)
    await scan([acs(10)])

    // Its one race is the one running now, which does not count, and with no
    // launcher nothing would end the wait.
    setActiveProfile('race')
    await scan([acs(10)])
    await scan([])
    await scan([acs(11)])

    expect(watcher.isGameWatcherArmed('ac')).toBe(false)
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
  })

  test('control: Close Apps ending a wait is not undone while the launcher runs', async () => {
    const { watcher, state, signal } = await load()
    launchedGamePath(state)
    watcher.armLaunchWatcher('ac', [CM_PROC])
    await scan([CM_PROC])

    signal.notifyCloseAppsRequested('ac')
    await scan([CM_PROC])
    await scan([CM_PROC, acs(10)])

    expect(watcher.isGameWatcherArmed('ac')).toBe(false)
    expect(launchProfileAppsMock).not.toHaveBeenCalled()
  })
})
