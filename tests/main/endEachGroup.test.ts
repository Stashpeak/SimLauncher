import { EventEmitter } from 'events'
import path from 'path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// #987 and #878 end to end: the real poll, auto-close, game watcher, launch and
// kill run against a small machine, and the tests only start, exit and look at
// processes on it. The unit suites pin each module against mocks of the others;
// what can go wrong here is between them, such as a race that begins while the
// close of the last one still runs.
//
// The machine answers with the delays measured in the app on 2026-12-31: a path
// lookup takes about 650 ms and a taskkill about 430 ms. Everything runs on one
// fake clock, the monotonic one included.
const LOOKUP_MS = 650
const TASKKILL_MS = 430

const CM = 'C:/Games/Content Manager/Content Manager.exe'
const ACS = 'C:/Games/AC/acs.exe'
const ACC = 'C:/Games/ACC/acc.exe'
const VR = 'C:/Tools/VR.exe'
const CREW_CHIEF = 'C:/Tools/CrewChief.exe'
const SIMHUB = 'C:/Tools/SimHub.exe'
const PEDALS = 'C:/Tools/Pedals.exe'

interface MachineProcess {
  pid: number
  path: string
  name: string
  /** Exits when asked with WM_CLOSE. Without it only a forced kill ends it. */
  obeysClose: boolean
  /** Windows refuses SimLauncher's kill, as for an app running as administrator. */
  denied: boolean
  exited: () => void
}

const keyOf = (appPath: string) => path.resolve(appPath).toLowerCase()

let machine: MachineProcess[] = []
let nextPid = 100
let starts: { path: string; at: number }[] = []
let kills: { path: string; forced: boolean; at: number }[] = []
let taskkillMs = TASKKILL_MS
// Apps that exit when asked, by path, for the ones SimLauncher starts itself.
const obeyingPaths = new Set<string>()
const deniedPaths = new Set<string>()
// Runs once, the moment a forced kill of this path is requested: how a test puts
// an event inside a close rather than before or after it.
let duringForcedKill: { path: string; run: () => void } | undefined
// The same for the polite request.
let duringPoliteClose: { path: string; run: () => void } | undefined
let taskkillThrows = false

function startProcess(appPath: string, exited: () => void = () => {}): number {
  nextPid += 1
  machine.push({
    pid: nextPid,
    path: appPath,
    name: path.basename(appPath).toLowerCase(),
    obeysClose: obeyingPaths.has(appPath),
    denied: deniedPaths.has(appPath),
    exited
  })
  starts.push({ path: appPath, at: Date.now() })
  return nextPid
}

function endProcess(target: number | string): void {
  const ended = machine.filter((entry) =>
    typeof target === 'number' ? entry.pid === target : keyOf(entry.path) === keyOf(target)
  )
  machine = machine.filter((entry) => !ended.includes(entry))
  ended.forEach((entry) => entry.exited())
}

const isRunning = (appPath: string) => machine.some((entry) => keyOf(entry.path) === keyOf(appPath))
const startsOf = (appPath: string) => starts.filter((start) => start.path === appPath)
const killsOf = (appPath: string, forced: boolean) =>
  kills.filter((kill) => kill.path === appPath && kill.forced === forced)

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void

function answerTaskkill(args: string[], callback: ExecCallback): void {
  if (taskkillThrows) {
    throw new Error('spawn taskkill EAGAIN')
  }
  const forced = args.includes('/F')
  const targets = args.includes('/IM')
    ? machine.filter((entry) => entry.name === args[args.indexOf('/IM') + 1].toLowerCase())
    : machine.filter((entry) => entry.pid === Number(args[args.indexOf('/PID') + 1]))
  targets.forEach((entry) => kills.push({ path: entry.path, forced, at: Date.now() }))

  const hook = forced ? duringForcedKill : duringPoliteClose
  if (hook && targets.some((entry) => entry.path === hook.path)) {
    if (forced) duringForcedKill = undefined
    else duringPoliteClose = undefined
    hook.run()
  }

  setTimeout(() => {
    // Asked for by PID, so whatever left in the meantime is simply not there.
    const alive = targets.filter((entry) => machine.includes(entry))
    if (alive.length === 0) {
      callback(new Error('not found'), '', 'ERROR: The process was not found.')
      return
    }
    if (forced && alive.some((entry) => entry.denied)) {
      callback(new Error('denied'), '', 'ERROR: Access is denied.')
      return
    }
    alive.filter((entry) => forced || entry.obeysClose).forEach((entry) => endProcess(entry.pid))
    callback(null, 'SUCCESS', '')
  }, taskkillMs)
}

function answerPowerShell(env: Record<string, string | undefined>, callback: ExecCallback): void {
  setTimeout(() => {
    const names = env.SIMLAUNCHER_TARGET_PROCESS_NAMES
    if (names !== undefined) {
      const wanted = new Set(JSON.parse(names) as string[])
      const instances = machine
        .filter((entry) => wanted.has(entry.name))
        .map((entry) => ({
          name: entry.name,
          processId: entry.pid,
          executablePath: path.resolve(entry.path),
          sessionId: 1
        }))
      callback(null, JSON.stringify(instances), '')
      return
    }
    const target = env.SIMLAUNCHER_TARGET_PROCESS_PATH?.toLowerCase()
    const pids = machine.filter((entry) => keyOf(entry.path) === target).map((entry) => entry.pid)
    callback(null, JSON.stringify(pids), '')
  }, LOOKUP_MS)
}

function spawnOnMachine(appPath: string) {
  const child = Object.assign(new EventEmitter(), {
    pid: 0,
    exitCode: null as number | null,
    signalCode: null,
    unref: () => {},
    kill: () => endProcess(child.pid)
  })
  child.pid = startProcess(appPath, () => {
    child.exitCode = 0
    child.emit('exit', 0)
  })
  queueMicrotask(() => child.emit('spawn'))
  return child
}

const storeData: Record<string, unknown> = {}

const app = (id: string, startWhen?: 'gameRunning') => ({
  id,
  enabled: true,
  ...(startWhen ? { startWhen } : {})
})
const profileSet = (profile: Record<string, unknown>) => ({
  activeProfileId: 'race',
  profiles: [{ id: 'race', name: 'Race', closeAppsOnGameExit: true, ...profile }]
})

/** Content Manager in front of acs.exe: VR starts with Launch, Crew Chief with the race. */
const acWithLauncher = (overrides: Record<string, unknown> = {}) =>
  profileSet({
    trackedProcessPaths: ['acs.exe'],
    utilities: [app('customapp1'), app('customapp2', 'gameRunning')],
    ...overrides
  })

function configure(profiles: Record<string, unknown>, gamePaths: Record<string, string>) {
  storeData.profiles = profiles
  storeData.gamePaths = gamePaths
  storeData.appPaths = {
    customapp1: VR,
    customapp2: CREW_CHIEF,
    simhub: SIMHUB,
    customapp3: PEDALS
  }
  storeData.customSlots = 4
  storeData.launchDelayMs = 0
}

const sendMock = vi.fn()
const sender = { isDestroyed: () => false, send: vi.fn(), once: vi.fn() }

// Everything that would otherwise outlive the test: the poll's timer, which
// reschedules itself while a window is subscribed (#1159), and the watcher.
const stops: (() => void)[] = []

async function boot() {
  vi.doMock('fs', () => ({
    default: {
      existsSync: (filePath: unknown) => typeof filePath === 'string' && /\.exe$/i.test(filePath)
    }
  }))
  vi.doMock('perf_hooks', () => ({ performance: { now: () => Date.now() } }))
  vi.doMock('child_process', () => ({
    spawn: spawnOnMachine,
    execFile: (
      command: string,
      args: string[],
      options: { env?: Record<string, string | undefined> },
      callback: ExecCallback
    ) =>
      command === 'taskkill'
        ? answerTaskkill(args, callback)
        : answerPowerShell(options.env ?? {}, callback)
  }))
  vi.doMock('../../src/main/processes/processSnapshot', () => ({
    readProcessSnapshot: () =>
      machine.map((entry) => ({ name: entry.name, processId: entry.pid, sessionId: 1 }))
  }))
  vi.doMock('../../src/main/processes/subsystem', () => ({
    isConsoleExecutable: () => Promise.resolve(false)
  }))
  vi.doMock('../../src/main/store', () => ({
    store: { get: (key: string) => storeData[key] },
    getStoredBoolean: (key: string, fallback = false) =>
      typeof storeData[key] === 'boolean' ? storeData[key] : fallback,
    getStoredStringRecord: (key: string) => (storeData[key] ?? {}) as Record<string, string>
  }))
  vi.doMock('../../src/main/errorLog', () => ({
    writeAppErrorLog: vi.fn(),
    writeMainErrorLog: vi.fn()
  }))

  const processes = await import('../../src/main/processes')
  const { launchActiveProfile } = await import('../../src/main/launchPhases')
  const state = await import('../../src/main/processes/state')
  const { describeGameWatchers } = await import('../../src/main/processes/gameWatcher')

  processes.initAutoClose()
  stops.push(processes.initGameWatcher({ getSender: () => sender as never, send: sendMock }), () =>
    processes.unsubscribeRunningApps(sender as never)
  )
  await run(processes.subscribeRunningApps(sender as never))

  return {
    ...processes,
    ...state,
    launch: (gameKey: string) => run(launchActiveProfile(sender as never, gameKey)),
    watcherOf: (gameKey: string) =>
      describeGameWatchers().armed.find((watcher) => watcher.gameKey === gameKey)
  }
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** Runs `operation` to its end, and a little past it. */
async function run<T>(operation: Promise<T>, ms = 3 * SECOND): Promise<T> {
  // Observed at once: a rejection during the advance must not be unhandled.
  const settled = operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
  await advance(ms)
  const result = await settled
  if ('error' in result) throw result.error
  return result.value
}

// The grace window, plus the scan that notices the exit and the close itself.
const PAST_THE_CLOSE = 22 * SECOND
// The settle window after a Launch, during which the watcher stays queued.
const PAST_THE_SETTLE = 12 * SECOND

const watcherResults = () =>
  sendMock.mock.calls
    .filter(([channel]) => channel === 'game-watcher-launch-result')
    .map(([, payload]) => (payload as { result: { launchedCount: number } }).result)

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  machine = []
  nextPid = 100
  starts = []
  kills = []
  taskkillMs = TASKKILL_MS
  taskkillThrows = false
  obeyingPaths.clear()
  deniedPaths.clear()
  duringForcedKill = undefined
  duringPoliteClose = undefined
  sendMock.mockReset()
  Object.keys(storeData).forEach((key) => delete storeData[key])
  configure({ ac: acWithLauncher() }, { ac: CM })
})

afterEach(() => {
  stops.splice(0).forEach((stop) => stop())
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetModules()
  ;[
    'fs',
    'perf_hooks',
    'child_process',
    '../../src/main/processes/processSnapshot',
    '../../src/main/processes/subsystem',
    '../../src/main/store',
    '../../src/main/errorLog'
  ].forEach((id) => vi.doUnmock(id))
})

/** Launches AC through Content Manager and drives one race long enough to count. */
async function launchAndRace(launch: (gameKey: string) => Promise<unknown>): Promise<void> {
  await launch('ac')
  await advance(PAST_THE_SETTLE)
  startProcess(ACS)
  await advance(3 * MINUTE)
}

describe('each group ends with its own process (#987)', () => {
  test('two races in one Content Manager session start and close the once-running group twice', async () => {
    const { launch, watcherOf } = await boot()

    await launch('ac')
    await advance(PAST_THE_SETTLE)
    expect([isRunning(CM), isRunning(VR), isRunning(CREW_CHIEF)]).toEqual([true, true, false])

    for (const race of [1, 2]) {
      startProcess(ACS)
      await advance(5 * SECOND)
      expect(startsOf(CREW_CHIEF)).toHaveLength(race)
      expect(isRunning(CREW_CHIEF)).toBe(true)
      await advance(3 * MINUTE)

      endProcess(ACS)
      await advance(14 * SECOND)
      expect(isRunning(CREW_CHIEF)).toBe(true)
      await advance(PAST_THE_CLOSE - 14 * SECOND)
      expect(isRunning(CREW_CHIEF)).toBe(false)
      expect([isRunning(CM), isRunning(VR)]).toEqual([true, true])
      // The automatic close is not Close Apps: the watch goes on.
      expect(watcherOf('ac')).toMatchObject({ phase: 'waiting', closeAppsSinceArmed: false })
      await advance(MINUTE)
    }

    // The launcher closes: today's auto-close takes what is left.
    endProcess(CM)
    await advance(PAST_THE_CLOSE)
    expect(isRunning(VR)).toBe(false)
    expect(watcherOf('ac')).toBeUndefined()
    expect(killsOf(VR, true)).toHaveLength(1)
    expect(killsOf(CREW_CHIEF, true)).toHaveLength(2)
  })

  test('the launcher closing during a race closes each app once, after the race', async () => {
    const { launch } = await boot()
    await launchAndRace(launch)

    endProcess(CM)
    await advance(MINUTE)
    expect([isRunning(VR), isRunning(CREW_CHIEF)]).toEqual([true, true])

    endProcess(ACS)
    await advance(PAST_THE_CLOSE)
    expect([isRunning(VR), isRunning(CREW_CHIEF)]).toEqual([false, false])
    expect(killsOf(VR, true)).toHaveLength(1)
    expect(killsOf(CREW_CHIEF, true)).toHaveLength(1)
  })

  test('the launcher closing seconds after the race leaves nothing running', async () => {
    const { launch, unclosedProcesses } = await boot()
    await launchAndRace(launch)

    endProcess(ACS)
    await advance(3 * SECOND)
    endProcess(CM)
    await advance(PAST_THE_CLOSE)

    expect([isRunning(VR), isRunning(CREW_CHIEF)]).toEqual([false, false])
    expect(unclosedProcesses.size).toBe(0)
  })

  // The accepted limit: `killProfileApps` refuses a list with a path that is no
  // longer configured, so the whole group waits for the launcher to close. The
  // app whose path was edited is no longer this profile's by then, so nothing is
  // claimed about it.
  test('the game track closes nothing when an edited path makes killProfileApps refuse', async () => {
    configure(
      {
        ac: acWithLauncher({
          utilities: [
            app('customapp1'),
            app('customapp2', 'gameRunning'),
            app('customapp3', 'gameRunning')
          ]
        })
      },
      { ac: CM }
    )
    const { launch } = await boot()
    await launchAndRace(launch)
    expect([isRunning(CREW_CHIEF), isRunning(PEDALS)]).toEqual([true, true])

    endProcess(ACS)
    await advance(5 * SECOND)
    ;(storeData.appPaths as Record<string, string>).customapp3 = 'C:/Tools/OtherPedals.exe'
    await advance(PAST_THE_CLOSE)
    expect([isRunning(CREW_CHIEF), isRunning(PEDALS)]).toEqual([true, true])
    // Nobody sees an automatic close's result, so the log has to say it.
    const { writeAppErrorLog } = await import('../../src/main/errorLog')
    expect(writeAppErrorLog).toHaveBeenCalledWith(
      'autoClose',
      expect.stringContaining('[ac] The apps that wait for the game were left running')
    )

    endProcess(CM)
    await advance(PAST_THE_CLOSE)
    expect([isRunning(VR), isRunning(CREW_CHIEF)]).toEqual([false, false])
  })

  // As Close Apps does (#976): without the hold, a companion that cannot be
  // closed drops out of the row until the close has registered it as left over.
  test('the row counts the game as launched for the length of the close', async () => {
    const { launch, getGamesHeldDuringClose } = await boot()
    await launchAndRace(launch)

    let heldDuringTheClose: string[] | undefined
    duringForcedKill = {
      path: CREW_CHIEF,
      run: () => (heldDuringTheClose = getGamesHeldDuringClose())
    }
    endProcess(ACS)
    await advance(PAST_THE_CLOSE)

    expect(heldDuringTheClose).toEqual(['ac'])
    expect(getGamesHeldDuringClose()).toEqual([])
  })
})

describe('a race that begins while the last one is being closed (#987)', () => {
  // Both ways it went wrong in the app: the race is seen before the app is gone,
  // or after it is gone and before the close has checked its result.
  const MOMENTS: [string, number][] = [
    ['before the app has exited', 4 * SECOND],
    ['before the close has checked its result', TASKKILL_MS]
  ]

  test.each(MOMENTS)(
    "a race that begins while the game's apps are being closed starts its waiting apps after the close: the game track, %s",
    async (_moment, killMs) => {
      const { launch, unclosedProcesses, watcherOf } = await boot()
      await launchAndRace(launch)

      taskkillMs = killMs
      let closeStartedAt = 0
      duringForcedKill = {
        path: CREW_CHIEF,
        run: () => {
          closeStartedAt = Date.now()
          startProcess(ACS)
        }
      }
      endProcess(ACS)
      await advance(PAST_THE_CLOSE + 10 * SECOND)

      expect(killsOf(CREW_CHIEF, true)).toHaveLength(1)
      expect(startsOf(CREW_CHIEF)).toHaveLength(2)
      expect(startsOf(CREW_CHIEF)[1].at).toBeGreaterThanOrEqual(closeStartedAt + killMs + LOOKUP_MS)
      expect(isRunning(CREW_CHIEF)).toBe(true)
      expect(watcherResults().map((result) => result.launchedCount)).toEqual([1, 1])
      expect(unclosedProcesses.size).toBe(0)
      expect(watcherOf('ac')?.phase).toBe('inSession')
    }
  )

  test.each(MOMENTS)(
    "a race that begins while the game's apps are being closed starts its waiting apps after the close: Close Apps, %s",
    async (_moment, killMs) => {
      const { launch, killLaunchedApps, unclosedProcesses, watcherOf } = await boot()
      await launchAndRace(launch)

      taskkillMs = killMs
      let closeStartedAt = 0
      duringForcedKill = {
        path: CREW_CHIEF,
        run: () => {
          closeStartedAt = Date.now()
          endProcess(ACS)
          startProcess(ACS)
        }
      }
      const result = await run(killLaunchedApps('ac'), 15 * SECOND)

      expect(result).toMatchObject({ success: true, closedCount: 2 })
      expect(startsOf(CREW_CHIEF)).toHaveLength(2)
      expect(startsOf(CREW_CHIEF)[1].at).toBeGreaterThanOrEqual(closeStartedAt + killMs + LOOKUP_MS)
      expect(isRunning(CREW_CHIEF)).toBe(true)
      expect(unclosedProcesses.size).toBe(0)
      expect(watcherOf('ac')?.phase).toBe('inSession')
    }
  )

  test.each([
    ['fails', () => deniedPaths.add(CREW_CHIEF), 1],
    ['throws', () => {}, 1]
  ])(
    'a close that %s does not leave the watcher queued: the game track',
    async (outcome, prepare, startCount) => {
      const { launch, watcherOf } = await boot()
      prepare()
      await launchAndRace(launch)

      if (outcome === 'throws') taskkillThrows = true
      endProcess(ACS)
      await advance(16 * SECOND)
      startProcess(ACS)
      await advance(10 * SECOND)

      // The app the close could not end is still there, so there is nothing to
      // start; what matters is that the watcher took the race.
      expect(startsOf(CREW_CHIEF)).toHaveLength(startCount)
      expect(watcherOf('ac')?.phase).toBe('inSession')
      expect(watcherResults()).toHaveLength(2)
    }
  )

  test.each(['fails', 'throws'])(
    'a close that %s does not leave the watcher queued: Close Apps',
    async (outcome) => {
      const { launch, killLaunchedApps, watcherOf } = await boot()
      if (outcome === 'fails') deniedPaths.add(CREW_CHIEF)
      await launchAndRace(launch)

      if (outcome === 'throws') taskkillThrows = true
      const close = run(killLaunchedApps('ac')).catch(() => 'threw')
      await close
      endProcess(ACS)
      startProcess(ACS)
      await advance(10 * SECOND)

      expect(watcherOf('ac')?.phase).toBe('inSession')
      expect(watcherResults()).toHaveLength(2)
    }
  )

  // The race is queued behind the close, not lost to it, so the tray has to keep
  // offering the one way to stop it (#883), and taking it has to work.
  test('Close Apps while a close holds a race back starts nothing for that race', async () => {
    const { launch, killLaunchedApps, watcherOf } = await boot()
    const { isCloseAppsAvailable } = await import('../../src/main/processes/closeAppsAvailability')
    await launchAndRace(launch)

    taskkillMs = 10 * SECOND
    let secondRaceAt = 0
    duringForcedKill = {
      path: CREW_CHIEF,
      run: () => {
        startProcess(ACS)
        secondRaceAt = Date.now()
      }
    }
    endProcess(ACS)
    await advance(20 * SECOND)
    expect(secondRaceAt).toBeGreaterThan(0)
    expect(watcherOf('ac')?.phase).toBe('queued')
    expect(isCloseAppsAvailable()).toBe(true)

    await run(killLaunchedApps(), 40 * SECOND)
    expect(startsOf(CREW_CHIEF)).toHaveLength(1)
    expect([isRunning(ACS), isRunning(CREW_CHIEF), isRunning(VR)]).toEqual([true, false, false])
  })

  test("another game's race is not held up by this close", async () => {
    configure(
      {
        ac: acWithLauncher(),
        acc: profileSet({ utilities: [app('customapp3', 'gameRunning')] })
      },
      { ac: CM, acc: ACC }
    )
    const { launch, killLaunchedApps } = await boot()
    await launchAndRace(launch)
    storeData.profiles = {
      ...(storeData.profiles as object),
      acc: profileSet({
        launchAutomatically: false,
        utilities: [app('customapp3', 'gameRunning')]
      })
    }
    await launch('acc')
    await advance(PAST_THE_SETTLE)

    taskkillMs = 20 * SECOND
    let secondRace = false
    duringForcedKill = {
      path: CREW_CHIEF,
      run: () => {
        // AC's next race queues first and has to wait; ACC's must not.
        endProcess(ACS)
        startProcess(ACS)
        secondRace = true
      }
    }
    const close = killLaunchedApps('ac')
    await advance(5 * SECOND)
    startProcess(ACC)
    await advance(5 * SECOND)

    expect(secondRace).toBe(true)
    expect(startsOf(CREW_CHIEF)).toHaveLength(1)
    expect(isRunning(PEDALS)).toBe(true)
    await run(close, 40 * SECOND)
  })
})

describe('graceful close (#987)', () => {
  test.each([
    ['asks politely first when graceful close is on', true],
    ['force-closes directly when it is off', false]
  ])('the game track %s', async (_case, graceful) => {
    storeData.gracefulCloseEnabled = graceful
    obeyingPaths.add(CREW_CHIEF)
    const { launch } = await boot()
    await launchAndRace(launch)

    endProcess(ACS)
    await advance(PAST_THE_CLOSE)

    expect(isRunning(CREW_CHIEF)).toBe(false)
    expect(killsOf(CREW_CHIEF, false)).toHaveLength(graceful ? 1 : 0)
    // It obeyed, so nothing had to be forced.
    expect(killsOf(CREW_CHIEF, true)).toHaveLength(graceful ? 0 : 1)
  })

  test('the game track forces an app that ignored the polite request', async () => {
    storeData.gracefulCloseEnabled = true
    const { launch } = await boot()
    await launchAndRace(launch)

    endProcess(ACS)
    await advance(PAST_THE_CLOSE)

    expect(isRunning(CREW_CHIEF)).toBe(false)
    const [asked] = killsOf(CREW_CHIEF, false)
    const [forced] = killsOf(CREW_CHIEF, true)
    expect(forced.at - asked.at).toBeGreaterThanOrEqual(3 * SECOND)
  })

  // The launcher closed two seconds after the race: its window ends while the
  // race's close still waits for an app that ignores the request. That close
  // knows nothing of the apps from before, so this one must not yield to it.
  test('the launcher track runs even while the game track is still closing', async () => {
    storeData.gracefulCloseEnabled = true
    const { launch } = await boot()
    await launchAndRace(launch)

    endProcess(ACS)
    await advance(2 * SECOND)
    endProcess(CM)
    await advance(PAST_THE_CLOSE)

    const [forced] = killsOf(CREW_CHIEF, true)
    const [asked] = killsOf(VR, false)
    expect(asked.at).toBeLessThan(forced.at)
    expect([isRunning(VR), isRunning(CREW_CHIEF)]).toEqual([false, false])
  })
})

describe('an automatic close leaves what another live game has enabled (#878)', () => {
  // AC started directly, as in the measurement of 2026-12-10, with SimHub shared
  // with ACC and VR its own.
  const acDirect = () => profileSet({ utilities: [app('simhub'), app('customapp1')] })
  const accWith = (overrides: Record<string, unknown> = {}) =>
    profileSet({ utilities: [app('simhub')], ...overrides })

  async function launchAcAndDrive(launch: (gameKey: string) => Promise<unknown>) {
    await launch('ac')
    await advance(3 * MINUTE)
    expect([isRunning(ACS), isRunning(SIMHUB), isRunning(VR)]).toEqual([true, true, true])
  }

  test("one game's auto-close leaves a companion another running game has enabled", async () => {
    configure({ ac: acDirect(), acc: accWith() }, { ac: ACS, acc: ACC })
    const { launch } = await boot()
    await launchAcAndDrive(launch)

    endProcess(ACS)
    await advance(6 * SECOND)
    startProcess(ACC)
    await advance(PAST_THE_CLOSE)
    expect(isRunning(SIMHUB)).toBe(true)
    // Only what ACC holds: AC's own companion still closes.
    expect(isRunning(VR)).toBe(false)

    // ACC's own close reaches it, though AC started it.
    await advance(3 * MINUTE)
    endProcess(ACC)
    await advance(PAST_THE_CLOSE)
    expect(isRunning(SIMHUB)).toBe(false)
  })

  test('a game that does not track its processes holds its apps too', async () => {
    configure({ ac: acDirect(), acc: accWith({ trackingEnabled: false }) }, { ac: ACS, acc: ACC })
    const { launch } = await boot()
    await launchAcAndDrive(launch)

    endProcess(ACS)
    startProcess(ACC)
    await advance(PAST_THE_CLOSE)

    expect([isRunning(SIMHUB), isRunning(VR)]).toEqual([true, false])
  })

  test("the same while the other game's launch is still in progress", async () => {
    configure(
      {
        ac: acDirect(),
        acc: accWith({ gamePosition: 'last', utilities: [app('simhub'), app('customapp3')] })
      },
      { ac: ACS, acc: ACC }
    )
    const { launch } = await boot()
    await launchAcAndDrive(launch)
    storeData.launchDelayMs = 30 * SECOND

    endProcess(ACS)
    await advance(3 * SECOND)
    const launching = launch('acc')
    await advance(PAST_THE_CLOSE)
    // The close has run by now, and ACC is not up yet.
    expect([isRunning(ACC), isRunning(VR)]).toEqual([false, false])
    expect(isRunning(SIMHUB)).toBe(true)

    await advance(30 * SECOND)
    await launching
    expect([isRunning(ACC), isRunning(SIMHUB)]).toEqual([true, true])
  })

  test("the same in the seconds after the launch, before the game's process is up", async () => {
    configure({ ac: acDirect(), acc: accWith() }, { ac: ACS, acc: ACC })
    const { launch } = await boot()
    await launchAcAndDrive(launch)

    endProcess(ACS)
    await advance(11 * SECOND)
    // A store stub: it exits at once and the store starts the game later.
    await launch('acc')
    endProcess(ACC)
    await advance(6 * SECOND)
    startProcess(ACC)
    await advance(PAST_THE_CLOSE)

    expect([isRunning(SIMHUB), isRunning(VR)]).toEqual([true, false])
  })

  test('the same while the other game waits for its race', async () => {
    configure(
      {
        ac: acDirect(),
        acc: accWith({
          launchAutomatically: false,
          utilities: [app('simhub'), app('customapp3', 'gameRunning')]
        })
      },
      { ac: ACS, acc: ACC }
    )
    const { launch, watcherOf } = await boot()
    await launchAcAndDrive(launch)
    await launch('acc')
    expect(watcherOf('acc')?.phase).toBe('waiting')
    await advance(MINUTE)

    endProcess(ACS)
    await advance(PAST_THE_CLOSE)

    expect([isRunning(SIMHUB), isRunning(VR)]).toEqual([true, false])
  })

  // The game path edited while the game runs: what SimLauncher started as the
  // game still counts, under the name it was started with (#874).
  test('the same when its game path was changed while it runs', async () => {
    configure({ ac: acDirect(), acc: accWith() }, { ac: ACS, acc: ACC })
    const { launch } = await boot()
    await launchAcAndDrive(launch)
    await launch('acc')
    storeData.gamePaths = { ac: ACS, acc: 'C:/Games/ACC/other.exe' }
    await advance(PAST_THE_SETTLE)

    endProcess(ACS)
    await advance(PAST_THE_CLOSE)

    expect([isRunning(ACC), isRunning(SIMHUB), isRunning(VR)]).toEqual([true, true, false])
  })

  // What SimLauncher started for the other game is that game's too, also after
  // its profile stopped listing the app.
  test('the same for an app SimLauncher started for the other game', async () => {
    configure({ ac: acDirect(), acc: accWith() }, { ac: ACS, acc: ACC })
    const { launch } = await boot()
    startProcess(ACS)
    startProcess(VR)
    await advance(3 * MINUTE)
    // Spaced out, so no tick of the poll that began before a start judges it.
    storeData.launchDelayMs = 5 * SECOND
    const launching = launch('acc')
    await advance(20 * SECOND)
    await launching
    storeData.profiles = {
      ...(storeData.profiles as object),
      acc: accWith({ utilities: [] })
    }
    await advance(PAST_THE_SETTLE)

    endProcess(ACS)
    await advance(PAST_THE_CLOSE)

    expect([isRunning(ACC), isRunning(SIMHUB), isRunning(VR)]).toEqual([true, true, false])
  })

  test('the game track spares it and the launcher track spares it again when the launcher closes', async () => {
    configure(
      {
        ac: acWithLauncher({
          utilities: [
            app('customapp1'),
            app('customapp2', 'gameRunning'),
            app('simhub', 'gameRunning')
          ]
        }),
        acc: accWith()
      },
      { ac: CM, acc: ACC }
    )
    const { launch } = await boot()
    await launchAndRace(launch)
    expect([isRunning(CREW_CHIEF), isRunning(SIMHUB)]).toEqual([true, true])

    endProcess(ACS)
    await advance(6 * SECOND)
    startProcess(ACC)
    await advance(PAST_THE_CLOSE)
    expect([isRunning(CREW_CHIEF), isRunning(SIMHUB)]).toEqual([false, true])

    endProcess(CM)
    await advance(PAST_THE_CLOSE)
    expect([isRunning(VR), isRunning(SIMHUB)]).toEqual([false, true])
  })

  test('with no other game live, both tracks close as before', async () => {
    configure(
      {
        ac: acWithLauncher({ utilities: [app('simhub'), app('customapp2', 'gameRunning')] }),
        acc: accWith({ utilities: [app('simhub'), app('customapp2')] })
      },
      { ac: CM, acc: ACC }
    )
    const { launch } = await boot()
    await launchAndRace(launch)

    endProcess(ACS)
    await advance(PAST_THE_CLOSE)
    expect([isRunning(CREW_CHIEF), isRunning(SIMHUB)]).toEqual([false, true])

    endProcess(CM)
    await advance(PAST_THE_CLOSE)
    expect(isRunning(SIMHUB)).toBe(false)
  })

  test.each([
    ['the row', 'ac'],
    ['the tray', undefined]
  ])('manual Close Apps is unchanged: %s', async (_from, gameKey) => {
    configure({ ac: acDirect(), acc: accWith() }, { ac: ACS, acc: ACC })
    const { launch, killLaunchedApps } = await boot()
    await launchAcAndDrive(launch)
    startProcess(ACC)
    await advance(5 * SECOND)

    await run(killLaunchedApps(gameKey))

    expect([isRunning(SIMHUB), isRunning(VR)]).toEqual([false, false])
    expect([isRunning(ACS), isRunning(ACC)]).toEqual([true, true])
  })

  test.each([
    ['the launcher track', () => ({ ac: acDirect() }), ACS],
    [
      'the game track',
      () => ({
        ac: acWithLauncher({
          utilities: [app('simhub', 'gameRunning'), app('customapp1', 'gameRunning')]
        })
      }),
      CM
    ]
  ])(
    'an app another game takes over during the graceful phase is not force-closed: %s',
    async (_track, acProfile, acPath) => {
      configure({ ...acProfile(), acc: accWith() }, { ac: acPath, acc: ACC })
      storeData.gracefulCloseEnabled = true
      const { launch, suppressedProcessNameMismatchWarnings } = await boot()
      await launch('ac')
      await advance(PAST_THE_SETTLE)
      if (acPath === CM) startProcess(ACS)
      await advance(3 * MINUTE)
      expect([isRunning(SIMHUB), isRunning(VR)]).toEqual([true, true])

      // SimHub is asked and keeps running, and ACC starts inside the wait.
      duringPoliteClose = { path: SIMHUB, run: () => startProcess(ACC) }
      endProcess(ACS)
      await advance(PAST_THE_CLOSE)

      expect(killsOf(SIMHUB, false)).toHaveLength(1)
      expect(killsOf(SIMHUB, true)).toHaveLength(0)
      expect(isRunning(SIMHUB)).toBe(true)
      expect(isRunning(VR)).toBe(false)
      // Nothing left behind that would swallow a later fast exit of SimHub.
      expect(suppressedProcessNameMismatchWarnings.size).toBe(0)
    }
  )
})
