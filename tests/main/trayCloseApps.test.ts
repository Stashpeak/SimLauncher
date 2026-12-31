/**
 * When the tray's Close Apps item is enabled (#883).
 *
 * The item is dimmed when there is nothing for it to do, and the unsafe mistake
 * is the opposite one: dimmed while Close Apps would still close, cancel or stop
 * something. So these tests boot the real `index.ts` with the real tray, launch
 * registries, running-apps read and Close Apps underneath, and read the menu
 * item itself. Only the machine (the process list, PowerShell, taskkill), the
 * store and the window are stand-ins.
 */
import path from 'path'
import type { ChildProcess } from 'child_process'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { WatcherState } from '../../src/shared/launchState'
import type { MockMenuItem, Tray as MockTray } from './electronMock'

const AC = 'C:\\Games\\AC\\acs.exe'
const ACC = 'C:\\Games\\ACC\\acc.exe'
const SIMHUB = 'C:\\Tools\\SimHub.exe'
const OVERLAY = 'C:\\Tools\\Overlay.exe'

interface MachineProcess {
  processId: number
  path: string
  /** Windows does not tell SimLauncher where it runs from: an elevated app (#390). */
  pathHidden?: boolean
  /** taskkill answers "Access is denied.". */
  protected?: boolean
}

let machine: MachineProcess[] = []
let processReadFails = false
// Holds the next process read: it answers with what ran when it was asked.
let nextReadGate: Promise<void> | null = null
const storeData: Record<string, unknown> = {}

const exeName = (filePath: string) => path.win32.basename(filePath).toLowerCase()

function takeProcessRead() {
  if (processReadFails) {
    return { processNames: new Set<string>(), processes: [], succeeded: false }
  }
  const processes = machine.map((entry) => ({
    name: exeName(entry.path),
    processId: entry.processId,
    sessionId: 1
  }))
  return { processNames: new Set(processes.map((entry) => entry.name)), processes, succeeded: true }
}

// The three commands the process modules run: the name-scoped enumeration, the
// path-scoped PID lookup, and taskkill. Nothing here starts a process.
function execFileOnMachine(
  command: string,
  args: string[],
  options: { env?: Record<string, string | undefined> },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) {
  if (command === 'powershell.exe') {
    const names = options.env?.SIMLAUNCHER_TARGET_PROCESS_NAMES
    const target = options.env?.SIMLAUNCHER_TARGET_PROCESS_PATH
    if (names) {
      const wanted = JSON.parse(names) as string[]
      const found = machine
        .filter((entry) => wanted.includes(exeName(entry.path)))
        .map((entry) => ({
          name: exeName(entry.path),
          processId: entry.processId,
          executablePath: entry.pathHidden ? null : entry.path,
          sessionId: 1
        }))
      callback(null, JSON.stringify(found), '')
      return
    }
    const processIds = machine
      .filter(
        (entry) => !entry.pathHidden && entry.path.toLowerCase() === (target ?? '').toLowerCase()
      )
      .map((entry) => entry.processId)
    callback(null, processIds.length > 0 ? JSON.stringify(processIds) : '', '')
    return
  }
  if (command === 'taskkill' && args.includes('/PID')) {
    const processId = Number(args[args.indexOf('/PID') + 1])
    if (machine.some((entry) => entry.processId === processId && entry.protected)) {
      callback(new Error('Access is denied.'), '', 'Access is denied.')
      return
    }
    machine = machine.filter((entry) => entry.processId !== processId)
    callback(null, '', '')
    return
  }
  throw new Error(`Unexpected command in this test: ${command} ${args.join(' ')}`)
}

type ProfileFixture = Record<string, unknown>

const profile = (utilities: string[], overrides: ProfileFixture = {}): ProfileFixture => ({
  id: 'race',
  name: 'Race',
  utilities: utilities.map((id) => ({ id, enabled: true })),
  ...overrides
})
const TRACKING_OFF = { trackingEnabled: false }

function configure(profiles: Record<string, ProfileFixture>) {
  storeData.gamePaths = { ac: AC, acc: ACC }
  storeData.appPaths = { customapp1: SIMHUB, customapp2: OVERLAY }
  storeData.customSlots = 2
  storeData.profiles = Object.fromEntries(
    Object.entries(profiles).map(([gameKey, fixture]) => [
      gameKey,
      { activeProfileId: 'race', profiles: [fixture] }
    ])
  )
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

async function boot() {
  vi.doMock('fs', () => ({
    default: {
      existsSync: (filePath: unknown) => typeof filePath === 'string' && /\.exe$/i.test(filePath)
    }
  }))
  vi.doMock('child_process', () => ({
    execFile: vi.fn(execFileOnMachine),
    spawn: vi.fn(() => {
      throw new Error('This test starts nothing')
    })
  }))
  vi.doMock('../../src/main/processes/tasklist', () => ({
    invalidateProcessNameCache: vi.fn(),
    readRunningProcessNames: vi.fn(() => {
      const read = takeProcessRead()
      const gate = nextReadGate ?? Promise.resolve()
      nextReadGate = null
      return gate.then(() => read)
    })
  }))
  vi.doMock('../../src/main/store', () => ({
    getStoredBoolean: (key: string, fallback = false) => {
      const value = storeData[key]
      return typeof value === 'boolean' ? value : fallback
    },
    getStoredStringRecord: (key: string) => storeData[key] ?? {},
    store: { get: (key: string) => storeData[key], store: storeData }
  }))
  vi.doMock('../../src/main/errorLog', () => ({
    installMainProcessErrorLogging: vi.fn(),
    writeAppErrorLog: vi.fn(),
    writeMainErrorLog: vi.fn()
  }))
  vi.doMock('../../src/main/security', () => ({ registerContentSecurityPolicy: vi.fn() }))
  vi.doMock('../../src/main/migrator', () => ({ migrateProfilesToNamedSets: vi.fn() }))
  vi.doMock('../../src/main/ipc', () => ({ registerHandlers: vi.fn() }))
  vi.doMock('../../src/main/window', () => ({
    createWindow: vi.fn(),
    getAppIconPath: () => 'C:/app/SimLauncher.ico',
    getMainWindow: () => null,
    sendToRenderer: vi.fn(),
    showMainWindow: vi.fn()
  }))

  await import('../../src/main/index')
  // Lets the whenReady().then(...) boot continuation run.
  await settle()

  const { Tray } = await import('electron')
  return {
    TrayMock: Tray as unknown as typeof MockTray,
    tray: await import('../../src/main/tray'),
    kill: await import('../../src/main/processes/kill'),
    running: await import('../../src/main/processes/running'),
    state: await import('../../src/main/processes/state'),
    launchState: await import('../../src/main/processes/launchState'),
    claims: await import('../../src/main/processes/switchClaim'),
    gameWatcher: await import('../../src/main/processes/gameWatcher'),
    debugState: await import('../../src/main/debugState')
  }
}

let app: Awaited<ReturnType<typeof boot>>
const stops: (() => void)[] = []

// The renderer's subscription, which starts the poll and makes the first read.
// The poll's own timer never fires in a test: every scan is asked for.
const webContents = {
  isDestroyed: () => false,
  once: vi.fn(),
  send: vi.fn()
} as unknown as WebContents

async function subscribe() {
  stops.push(() => app.running.unsubscribeRunningApps(webContents))
  await app.running.subscribeRunningApps(webContents)
}

/** Boots with nothing running and lets the first read finish. */
async function bootIdle(
  profiles: Record<string, ProfileFixture> = { ac: profile(['customapp1']) }
) {
  configure(profiles)
  app = await boot()
  await subscribe()
}

const scan = () => app.running.publishRunningApps('scan')

function closeAppsItem(): MockMenuItem {
  const tray = app.TrayMock.instances.at(-1)
  const menu = tray?.contextMenu as { template: MockMenuItem[] }
  return menu.template.find((item) => item.label === 'Close Apps')!
}

// Electron's own default: an item that says nothing about it is enabled.
const isEnabled = () => closeAppsItem().enabled !== false

/** Clicks through to the real Close Apps, and says whether it found anything to act on. */
async function closeAppsActs(): Promise<boolean> {
  const result = await app.kill.killLaunchedApps()
  return result.closedCount + result.failedCount > 0
}

function recordLaunched(appPath: string, gameKey: string, processId: number, isGame = false) {
  app.state.runningProcesses.set(appPath.toLowerCase(), {
    process: { pid: processId, exitCode: null, signalCode: null } as unknown as ChildProcess,
    path: appPath,
    name: path.win32.basename(appPath),
    gameKey,
    isGame
  })
}

function registerPrompt(handoffId: number, gameKey: string) {
  app.state.registerPendingElevatedHandoff(handoffId, {
    gameKey,
    appKey: 'customapp1',
    appPath: SIMHUB,
    cancel: () => true
  })
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  machine = []
  processReadFails = false
  nextReadGate = null
  Object.keys(storeData).forEach((key) => delete storeData[key])
})

afterEach(() => {
  // Ends the running-apps poll, which would otherwise keep reading this file's
  // machine from an earlier test's module instance.
  stops.splice(0).forEach((stop) => stop())
  vi.restoreAllMocks()
})

test('it stays enabled until the first process read has answered', async () => {
  configure({ ac: profile(['customapp1']) })
  app = await boot()
  expect(isEnabled()).toBe(true)

  await subscribe()
  expect(isEnabled()).toBe(false)
})

// The item against what Close Apps really does with the same machine: enabled
// when it would find a companion to act on, dimmed when it would only say that
// there is nothing to close.
test.each<{
  what: string
  profiles?: Record<string, ProfileFixture>
  processes: MachineProcess[]
  launched?: string
  enabled: boolean
}>([
  { what: 'nothing runs', processes: [], enabled: false },
  {
    what: 'only the game runs',
    processes: [{ processId: 10, path: AC }],
    enabled: false
  },
  {
    what: 'a configured companion started outside SimLauncher runs',
    processes: [{ processId: 20, path: SIMHUB }],
    enabled: true
  },
  {
    what: 'another program with the same file name runs',
    processes: [{ processId: 21, path: 'C:\\Elsewhere\\SimHub.exe' }],
    enabled: false
  },
  {
    what: 'a companion runs whose path Windows hides',
    processes: [{ processId: 22, path: SIMHUB, pathHidden: true }],
    enabled: true
  },
  {
    what: 'a companion of a fire-and-forget profile runs',
    profiles: { ac: profile(['customapp1'], TRACKING_OFF) },
    processes: [{ processId: 23, path: SIMHUB }],
    enabled: false
  },
  {
    what: 'a companion runs that a fire-and-forget profile shares with a tracked one',
    profiles: { ac: profile(['customapp1'], TRACKING_OFF), acc: profile(['customapp1']) },
    processes: [{ processId: 24, path: SIMHUB }],
    enabled: true
  },
  {
    what: 'a launched companion runs that its profile no longer lists',
    profiles: { ac: profile([]) },
    processes: [{ processId: 25, path: OVERLAY }],
    launched: OVERLAY,
    enabled: true
  },
  {
    what: 'a companion runs that Close Apps cannot close',
    processes: [{ processId: 26, path: SIMHUB, protected: true }],
    enabled: true
  }
])('$what: enabled is $enabled', async ({ profiles, processes, launched, enabled }) => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await bootIdle(profiles)
  expect(isEnabled()).toBe(false)

  machine = processes
  if (launched) recordLaunched(launched, 'ac', processes[0].processId)
  await scan()
  expect(isEnabled()).toBe(enabled)

  expect(await closeAppsActs()).toBe(enabled)
  // Dimmed again once nothing is left, and still offered for an app that
  // refused to close: another click would try it again.
  const leftToClose = enabled && machine.length > 0
  expect(isEnabled()).toBe(leftToClose)
})

test('a companion that exits dims it again', async () => {
  await bootIdle()
  machine = [{ processId: 20, path: SIMHUB }]
  await scan()
  expect(isEnabled()).toBe(true)

  machine = []
  await scan()
  expect(isEnabled()).toBe(false)
})

// The renderer is told nothing is running, which is what it always was told
// about a failed read. The tray must not take "could not look" for an answer.
test('a failed process read enables it until a read succeeds', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  processReadFails = true
  await scan()
  expect(isEnabled()).toBe(true)

  processReadFails = false
  await scan()
  expect(isEnabled()).toBe(false)
})

test('a read that throws enables it too', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  const profiles = storeData.profiles
  Object.defineProperty(storeData, 'profiles', {
    configurable: true,
    enumerable: true,
    get: () => {
      throw new Error('store corrupted')
    }
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await expect(scan()).rejects.toThrow('store corrupted')
  expect(isEnabled()).toBe(true)

  Object.defineProperty(storeData, 'profiles', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: profiles
  })
  await scan()
  expect(isEnabled()).toBe(false)
})

// The poll stops with its last subscriber, so nothing would correct an answer
// taken before that.
test('it is enabled while the running-apps poll is stopped', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  app.running.unsubscribeRunningApps(webContents)
  expect(isEnabled()).toBe(true)

  await subscribe()
  expect(isEnabled()).toBe(false)
})

// The renderer drops its subscription when the last game is removed, which can
// happen before the first read has answered. No poll may start for nobody: its
// scans would skip the read, and an early "nothing runs" would stand for good.
test('it stays enabled when the subscriber leaves before the first read has answered', async () => {
  configure({ ac: profile(['customapp1']) })
  app = await boot()

  let finishRead = () => {}
  nextReadGate = new Promise((resolve) => {
    finishRead = resolve
  })
  stops.push(() => app.running.unsubscribeRunningApps(webContents))
  const subscribed = app.running.subscribeRunningApps(webContents)
  app.running.unsubscribeRunningApps(webContents)
  finishRead()
  await subscribed
  expect(isEnabled()).toBe(true)
  expect(app.running.describeRunningAppsMonitor()).toMatchObject({
    monitorActive: false,
    subscribers: 0
  })

  await subscribe()
  expect(isEnabled()).toBe(false)
})

test('a launch enables it from its registration, before anything has started', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  const controller = app.state.registerActiveLaunch('ac')
  expect(isEnabled()).toBe(true)
  await scan()
  expect(isEnabled()).toBe(true)

  app.state.unregisterActiveLaunch('ac', controller)
  await scan()
  expect(isEnabled()).toBe(false)
})

// A launch ends the moment its last app started, and the read that will see the
// app is still to come. An older read that lands in between saw a machine
// without it, so its "nothing runs" must not dim the item over a running app.
test('a companion a launch just started keeps it enabled before a read has seen it', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)
  const controller = app.state.registerActiveLaunch('ac')

  let finishOlderRead = () => {}
  nextReadGate = new Promise((resolve) => {
    finishOlderRead = resolve
  })
  const olderScan = scan()
  await settle()
  machine = [{ processId: 30, path: SIMHUB }]
  recordLaunched(SIMHUB, 'ac', 30)
  app.state.unregisterActiveLaunch('ac', controller)
  expect(isEnabled()).toBe(true)

  finishOlderRead()
  await olderScan
  expect(isEnabled()).toBe(true)

  await scan()
  expect(isEnabled()).toBe(true)
  machine = []
  await scan()
  expect(isEnabled()).toBe(false)
})

// `get-running-apps` reads beside the poll, so two reads can finish in the
// order opposite to the one they looked in.
test('an older read that finishes last does not overrule a newer one', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  let finishOlderRead = () => {}
  nextReadGate = new Promise((resolve) => {
    finishOlderRead = resolve
  })
  const olderRead = app.running.getRunningApps()
  machine = [{ processId: 20, path: SIMHUB }]
  await scan()
  expect(isEnabled()).toBe(true)

  finishOlderRead()
  await olderRead
  expect(isEnabled()).toBe(true)
})

test.each<{ watcher: WatcherState; enabled: boolean }>([
  { watcher: { origin: 'launch', phase: 'waiting' }, enabled: true },
  { watcher: { origin: 'launch', phase: 'queued' }, enabled: true },
  { watcher: { origin: 'launch', phase: 'starting' }, enabled: true },
  { watcher: { origin: 'launch', phase: 'inSession' }, enabled: false },
  // Armed all the time once the option is on, and Close Apps never ends it.
  { watcher: { origin: 'outside', phase: 'waiting' }, enabled: false },
  // Close Apps takes the running race into the baseline, so its start is off.
  { watcher: { origin: 'outside', phase: 'queued' }, enabled: true },
  { watcher: { origin: 'outside', phase: 'starting' }, enabled: true },
  { watcher: { origin: 'outside', phase: 'inSession' }, enabled: false }
])(
  'a watcher armed by $watcher.origin that is $watcher.phase: enabled is $enabled',
  async ({ watcher, enabled }) => {
    await bootIdle()
    expect(isEnabled()).toBe(false)

    app.launchState.setWatcherState('ac', watcher)
    expect(isEnabled()).toBe(enabled)

    // Its end starts nothing, so there is no read to wait for.
    app.launchState.setWatcherState('ac', null)
    expect(isEnabled()).toBe(false)
  }
)

test('Close Apps disarms a wait that Launch armed, and that dims the item', async () => {
  await bootIdle({
    ac: profile([], { utilities: [{ id: 'customapp1', enabled: true, startWhen: 'gameRunning' }] })
  })
  expect(isEnabled()).toBe(false)

  expect(app.gameWatcher.armLaunchWatcher('ac', [])).toEqual({ armed: true })
  expect(isEnabled()).toBe(true)

  expect(await closeAppsActs()).toBe(false)
  expect(app.gameWatcher.isGameWatcherArmed('ac')).toBe(false)
  expect(isEnabled()).toBe(false)
})

test('an unanswered consent prompt of a tracked profile enables it, and its answer is read first', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  registerPrompt(1, 'ac')
  expect(isEnabled()).toBe(true)
  await scan()
  expect(isEnabled()).toBe(true)

  // Answered Yes: the app runs elevated, and no read has seen it yet.
  machine = [{ processId: 40, path: SIMHUB, pathHidden: true }]
  const { invalidateProcessNameCache } = await import('../../src/main/processes/tasklist')
  vi.mocked(invalidateProcessNameCache).mockClear()
  app.state.unregisterPendingElevatedHandoff(1)
  expect(isEnabled()).toBe(true)
  // Nor may the next read be answered from a list cached before the app started.
  expect(invalidateProcessNameCache).toHaveBeenCalledTimes(1)
  await scan()
  expect(isEnabled()).toBe(true)

  machine = []
  await scan()
  expect(isEnabled()).toBe(false)
})

test('Close Apps cancels a tracked prompt, and that dims the item', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)
  registerPrompt(2, 'ac')
  expect(isEnabled()).toBe(true)

  expect(await app.kill.killLaunchedApps()).toMatchObject({ strandedConsentPrompts: 1 })
  expect(isEnabled()).toBe(false)
})

// A profile save and a config import cancel prompts without closing anything, and
// the prompt may have been answered Yes a moment before.
test('a prompt cancelled by something else leaves it enabled until a read has looked', async () => {
  await bootIdle()
  registerPrompt(6, 'ac')

  app.state.cancelPendingElevatedHandoffs()
  expect(isEnabled()).toBe(true)
  expect(app.debugState.buildDebugState().closeApps).toMatchObject({
    available: true,
    companions: 'unknown',
    trackedPromptPending: false
  })
  await scan()
  expect(isEnabled()).toBe(false)
})

// Whose prompt it is comes from the store. The registration asks inside the
// elevated launch, so an unreadable store may neither fail it nor dim the item.
test('a prompt whose profile cannot be read enables it', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  Object.defineProperty(storeData, 'profiles', {
    configurable: true,
    enumerable: true,
    get: () => {
      throw new Error('store corrupted')
    }
  })
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(() => registerPrompt(7, 'ac')).not.toThrow()
  expect(isEnabled()).toBe(true)
  expect(logged).toHaveBeenCalled()
})

test('a prompt of a fire-and-forget profile does not count until its tracking is on', async () => {
  await bootIdle({ ac: profile(['customapp1'], TRACKING_OFF) })
  registerPrompt(3, 'ac')
  expect(isEnabled()).toBe(false)

  configure({ ac: profile(['customapp1']) })
  await app.running.publishRunningApps('config')
  expect(isEnabled()).toBe(true)

  configure({ ac: profile(['customapp1'], TRACKING_OFF) })
  await app.running.publishRunningApps('config')
  expect(isEnabled()).toBe(false)
  app.state.unregisterPendingElevatedHandoff(3)
})

// The answer in hand is about the profile as it was, so it is not used from the
// moment the save publishes, not from the end of the read that follows.
test('a saved profile enables it until the new profile has been read', async () => {
  await bootIdle({ ac: profile([]) })
  machine = [{ processId: 20, path: SIMHUB }]
  await scan()
  expect(isEnabled()).toBe(false)

  configure({ ac: profile(['customapp1']) })
  const published = app.running.publishRunningApps('config')
  expect(isEnabled()).toBe(true)
  await published
  expect(isEnabled()).toBe(true)

  configure({ ac: profile([]) })
  await app.running.publishRunningApps('config')
  expect(isEnabled()).toBe(false)
})

// A switch is a registered launch until it replies, and Close Apps stops it.
// What stays after that is the claim, which waits for the row to save the new
// profile: Close Apps neither ends it nor keeps that save from landing.
test('a profile switch counts while its sequence runs, not while it waits to be saved', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  const controller = app.state.registerActiveLaunch('ac')
  const token = app.claims.claimProfileSwitch('ac', { id: 1, once: vi.fn() } as never, 'practice')
  expect(isEnabled()).toBe(true)

  app.state.unregisterActiveLaunch('ac', controller)
  await scan()
  expect(app.claims.isProfileSwitchInFlight('ac')).toBe(true)
  expect(isEnabled()).toBe(false)

  expect(await closeAppsActs()).toBe(false)
  expect(app.claims.isProfileSwitchInFlight('ac')).toBe(true)
  app.claims.commitProfileSwitch('ac', token)
})

test('a tray turned on again shows the state as it is by then', async () => {
  await bootIdle()
  expect(isEnabled()).toBe(false)

  app.tray.applyTrayVisibility(false)
  const controller = app.state.registerActiveLaunch('ac')
  app.tray.applyTrayVisibility(true)
  expect(app.TrayMock.instances).toHaveLength(2)
  expect(isEnabled()).toBe(true)

  app.tray.applyTrayVisibility(false)
  app.state.unregisterActiveLaunch('ac', controller)
  await scan()
  app.tray.applyTrayVisibility(true)
  expect(isEnabled()).toBe(false)

  registerPrompt(4, 'ac')
  expect(isEnabled()).toBe(true)
  app.state.unregisterPendingElevatedHandoff(4)
})

// The menu stays the one attached with setContextMenu, which is what opens it
// from the keyboard. Only the item changes.
test('changing the state neither rebuilds nor re-attaches the menu', async () => {
  await bootIdle()
  const item = closeAppsItem()
  expect(item.enabled).toBe(false)

  machine = [{ processId: 20, path: SIMHUB }]
  await scan()

  expect(item.enabled).toBe(true)
  expect(closeAppsItem()).toBe(item)
  expect(app.TrayMock.instances[0].setContextMenu).toHaveBeenCalledTimes(1)
})

test('the debug snapshot shows the item and what decides it', async () => {
  await bootIdle()
  expect(app.debugState.buildDebugState()).toMatchObject({
    closeApps: {
      available: false,
      companions: 'none',
      launchInFlight: false,
      watchers: [],
      trackedPromptPending: false
    },
    tray: { exists: true, closeAppsEnabled: false }
  })

  const controller = app.state.registerActiveLaunch('acc')
  app.launchState.setWatcherState('ac', { origin: 'launch', phase: 'waiting' })
  registerPrompt(5, 'ac')
  machine = [{ processId: 20, path: SIMHUB }]
  await scan()

  const snapshot = app.debugState.buildDebugState()
  expect(snapshot).toMatchObject({
    closeApps: {
      available: true,
      companions: 'closable',
      launchInFlight: true,
      watchers: ['ac'],
      trackedPromptPending: true
    },
    tray: { exists: true, closeAppsEnabled: true }
  })
  expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot)

  app.state.unregisterActiveLaunch('acc', controller)
  expect(app.debugState.buildDebugState()).toMatchObject({
    closeApps: { companions: 'unknown', launchInFlight: false }
  })
  app.state.unregisterPendingElevatedHandoff(5)
  app.tray.applyTrayVisibility(false)
  expect(app.debugState.buildDebugState()).toMatchObject({
    tray: { exists: false, closeAppsEnabled: null }
  })
})
