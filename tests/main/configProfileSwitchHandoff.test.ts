import { expect, test, vi, beforeEach } from 'vitest'

/**
 * #782: a profile switch has to cancel a pending elevated (UAC) handoff left
 * behind by the outgoing profile.
 *
 * The reason this lives on `save-profile` and not only on `switch-profile-apps`
 * is that the renderer frequently never calls the latter. It gates the whole
 * IPC on a diff built from a tasklist snapshot, and a pending handoff has never
 * started, so it contributes zero to both halves of that diff and the renderer
 * falls through to this save instead.
 *
 * The REAL `../../src/main/profiles` is used deliberately. The leaving-slot
 * calculation is the entire fix, so a mocked version would prove nothing beyond
 * "the handler calls a function".
 *
 * And the REAL pending-handoff registry and launch controllers (#873). These
 * tests used to mock the cancel and the abort and assert on the predicate they
 * were handed, with the stranded count hard-wired to 1. That could not show
 * which hosts actually died, could not represent a count other than 1, and
 * could not see the abort killing hosts the predicate had spared, which is the
 * bug #873 is about. Each handoff below is registered the way spawn.ts
 * registers one, and its cancel records that its host was killed.
 */

type MockIpcHandler = (...args: unknown[]) => unknown
type StateModule = typeof import('../../src/main/processes/state')

const sendToRenderer = vi.fn()
let state: StateModule
// The handoffs whose host a cancel killed, by the name the test gave them.
const killedHosts: string[] = []
let nextHandoffId = 1

interface StoredState {
  profiles?: Record<string, unknown>
  appPaths?: Record<string, string>
  gamePaths?: Record<string, string>
  customSlots?: number
}

let storedState: StoredState = {}

async function loadConfigModule(initial: StoredState) {
  const { clearIpcHandlers } = await import('electron')
  ;(clearIpcHandlers as () => void)()
  storedState = { customSlots: 1, ...initial }

  vi.doMock('electron-store', () => ({
    default: class MockStore {
      get store() {
        return storedState as Record<string, unknown>
      }

      get(key: string) {
        return (storedState as Record<string, unknown>)[key]
      }

      set(key: string, value: unknown) {
        ;(storedState as Record<string, unknown>)[key] = value
      }

      clear() {
        storedState = {}
      }
    }
  }))
  state = await import('../../src/main/processes/state')
  vi.doMock('../../src/main/migrator', () => ({ migrateProfilesToNamedSets: vi.fn() }))
  vi.doMock('../../src/main/processes', () => ({
    publishRunningApps: vi.fn(async () => {}),
    abortActiveLaunches: state.abortActiveLaunches,
    cancelDepartingHandoffs: state.cancelDepartingHandoffs,
    cancelPendingElevatedHandoffs: state.cancelPendingElevatedHandoffs
  }))
  vi.doMock('../../src/main/tray', () => ({ applyTrayVisibility: vi.fn() }))
  vi.doMock('../../src/main/window', () => ({
    applyRuntimeConfigSettings: vi.fn(),
    getMainWindow: vi.fn(),
    sendToRenderer
  }))

  const mod = await import('../../src/main/ipc/config')
  mod.registerConfigHandlers()
}

/**
 * A pending handoff as spawn.ts registers it. `hostAlive: false` models a host
 * that already exited with its callback still to run, whose kill reaches nothing.
 */
function pendingHandoff(
  name: string,
  handoff: { gameKey?: string; appKey?: string; appPath: string },
  hostAlive = true
): void {
  state.registerPendingElevatedHandoff(nextHandoffId++, {
    ...handoff,
    cancel: () => {
      if (hostAlive) {
        killedHosts.push(name)
      }
      return hostAlive
    }
  })
}

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const { __ipcHandlers } = await import('electron')
  return (__ipcHandlers as Record<string, MockIpcHandler>)[channel]({}, ...args)
}

const saveProfile = (gameKey: string, profileSet: unknown) =>
  invoke('save-profile', gameKey, profileSet)

const utility = (id: string) => ({ id, enabled: true })

function profileSet(activeProfileId: string, profiles: Record<string, string[]>) {
  return {
    activeProfileId,
    profiles: Object.entries(profiles).map(([id, utilityIds]) => ({
      id,
      name: id,
      utilities: utilityIds.map(utility)
    }))
  }
}

// Real slot keys. `getEnabledUtilityEntries` drops anything that is not a
// built-in utility or a configured custom slot, so an invented key would make
// every profile below resolve to zero entries and every assertion here vacuous.
const APP_PATHS = {
  customapp1: 'C:/Tools/Admin Tool.exe',
  simhub: 'C:/Tools/SimHub.exe',
  crewchief: 'C:/Tools/Other.exe'
}

const QUIET_TO_LOUD = { quiet: ['customapp1'], loud: ['simhub'] }

/**
 * The stranded-prompt counts this save pushed to the renderer. Asserting on the
 * push rather than on the handler's return value is the point: three of the four
 * callers that change the active profile never read a return value (Codex P2 on
 * #782).
 */
function pushedStrandedCounts(): number[] {
  return sendToRenderer.mock.calls
    .filter(([channel]) => channel === 'stranded-consent-prompts')
    .map(([, count]) => count as number)
}

beforeEach(() => {
  vi.resetModules()
  sendToRenderer.mockClear()
  killedHosts.length = 0
})

// A launch still in flight belongs to the profile being left, so the switch
// stops it. Scoped to this game, so a switch on one game never stops another
// game's launch (#842). Stopping the sequence is not the same as killing its
// prompts any more (#873): that is the next tests' business.
test('a switch stops the outgoing launch and only that game (#842)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
  })
  const acLaunch = state.registerActiveLaunch('ac')
  const accLaunch = state.registerActiveLaunch('acc')

  await saveProfile('ac', profileSet('loud', QUIET_TO_LOUD))

  expect(acLaunch.signal.aborted).toBe(true)
  expect(accLaunch.signal.aborted).toBe(false)
})

// The guard that makes the abort safe. `save-profile` is also the editor's
// Save, and aborting a live launch because the user edited the profile they are
// already on would break a launch they never asked to stop.
test('editing the active profile does not stop a launch in flight (#842)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', { quiet: ['customapp1', 'simhub'], loud: ['simhub'] }) }
  })
  const acLaunch = state.registerActiveLaunch('ac')
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', profileSet('quiet', { quiet: ['simhub'], loud: ['simhub'] }))

  expect(acLaunch.signal.aborted).toBe(false)
  // Editing the profile you are on is not a switch, whatever moved inside it,
  // so a prompt the user is mid-way through answering survives.
  expect(killedHosts).toEqual([])
  expect(pushedStrandedCounts()).toEqual([])
})

// The acceptance criterion from #782, on the path the renderer actually takes.
// Profile "quiet" holds the app with the unanswered prompt and profile "loud"
// does not, so the switch leaves it behind. The incoming profile's own prompt
// and another game's prompt on the same slot key both survive.
test('a switch kills only the prompt of an app the outgoing profile alone enabled (#782)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
  })
  pendingHandoff('leaving', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })
  pendingHandoff('incoming', { gameKey: 'ac', appKey: 'simhub', appPath: APP_PATHS.simhub })
  pendingHandoff('other game', {
    gameKey: 'acc',
    appKey: 'customapp1',
    appPath: APP_PATHS.customapp1
  })

  await saveProfile('ac', profileSet('loud', QUIET_TO_LOUD))

  expect(killedHosts).toEqual(['leaving'])
  // Killing the host leaves the consent dialog on screen, so the count has to
  // reach the renderer or the user is never told it is dead (#809).
  expect(pushedStrandedCounts()).toEqual([1])
})

// The count is what this save killed, not a shared tally somebody else may have
// left behind or may still need (#873). Two leaving prompts are reported as two;
// a second save of the same switch finds nothing left and reports nothing.
test('a switch reports exactly the prompts it killed, once (#873)', async () => {
  const twoLeaving = { quiet: ['customapp1', 'crewchief'], loud: ['simhub'] }
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', twoLeaving) }
  })
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })
  pendingHandoff('crew', { gameKey: 'ac', appKey: 'crewchief', appPath: APP_PATHS.crewchief })

  await saveProfile('ac', profileSet('loud', twoLeaving))
  await saveProfile('ac', profileSet('quiet', twoLeaving))
  await saveProfile('ac', profileSet('loud', twoLeaving))

  expect(killedHosts).toEqual(['admin', 'crew'])
  expect(pushedStrandedCounts()).toEqual([2])
})

// A host that already exited, whose callback simply has not run yet, was not
// killed, so its prompt is not stranded either and nothing may claim it was.
test('a prompt whose host was already gone is not reported (#873)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
  })
  pendingHandoff(
    'exited',
    { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 },
    false
  )

  await saveProfile('ac', profileSet('loud', QUIET_TO_LOUD))

  expect(pushedStrandedCounts()).toEqual([])
})

// Deleting the ACTIVE profile moves `activeProfileId` to whatever survives,
// which is a switch by every definition this handler uses (Codex P2 on #782).
// Written as a shrinking profiles array rather than a reordering one so it also
// fails if the leaving set is ever gated on the profile count holding.
test('deleting the active profile kills the prompts it alone enabled (#782)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
  })
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', profileSet('loud', { loud: ['simhub'] }))

  expect(killedHosts).toEqual(['admin'])
  expect(pushedStrandedCounts()).toEqual([1])
})

// The other half of the delete, and what the 1.2.0 smoke run met (#873): the
// profile that becomes active also enables the slot, so nothing is leaving and
// the prompt is still worth answering. Same rule as a switch.
test('deleting the active profile keeps a prompt the new active profile also enables (#873)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: {
      ac: profileSet('only admin', { test: ['customapp1', 'simhub'], 'only admin': ['customapp1'] })
    }
  })
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', profileSet('test', { test: ['customapp1', 'simhub'] }))

  expect(killedHosts).toEqual([])
  expect(pushedStrandedCounts()).toEqual([])
})

// The over-cancel half. An app both profiles enable is not leaving, so its
// prompt is still worth answering and must survive the switch, and with nothing
// leaving the launch in flight is not stopped either.
test('a switch leaves a prompt alone when the incoming profile enables it too (#782)', async () => {
  const shared = { quiet: ['customapp1'], loud: ['customapp1', 'simhub'] }
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', shared) }
  })
  const acLaunch = state.registerActiveLaunch('ac')
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', profileSet('loud', shared))

  expect(killedHosts).toEqual([])
  expect(acLaunch.signal.aborted).toBe(false)
})

// Two slots, one exe, different `appArgs` (#357). Comparing paths alone calls
// the outgoing slot retained because the incoming profile happens to run the
// same binary, so the old prompt survives and approving it launches that exe
// with the OUTGOING slot's arguments (Codex P1 on #782). And the other way:
// the retained slot's prompt on that same exe must survive.
test('two slots on one exe: only the leaving slot loses its prompt (#782)', async () => {
  const sharedExe = 'C:/Tools/Shared Utility.exe'
  const sets = (activeProfileId: string) => ({
    activeProfileId,
    profiles: [
      { id: 'quiet', name: 'quiet', utilities: [utility('customapp1')] },
      { id: 'loud', name: 'loud', utilities: [utility('customapp2')] }
    ]
  })
  await loadConfigModule({
    appPaths: { customapp1: sharedExe, customapp2: sharedExe },
    customSlots: 2,
    profiles: { ac: sets('quiet') }
  })
  pendingHandoff('leaving', { gameKey: 'ac', appKey: 'customapp1', appPath: sharedExe })
  pendingHandoff('retained', { gameKey: 'ac', appKey: 'customapp2', appPath: sharedExe })
  // The registry stores the path AS LAUNCHED while the leaving set comes from
  // the current config, so a slot whose exe was edited in Settings mid-prompt
  // has to be matched by its key alone (Codex P2 on #842).
  pendingHandoff('leaving, older exe', {
    gameKey: 'ac',
    appKey: 'customapp1',
    appPath: 'C:/Tools/Some Older Binary.exe'
  })

  await saveProfile('ac', sets('loud'))

  expect(killedHosts).toEqual(['leaving', 'leaving, older exe'])
  expect(pushedStrandedCounts()).toEqual([2])
})

// A switch never stops the game, so it must never kill the game's own prompt
// either: that would silently kill a game launch the user is still being
// prompted for, and the game is not in the incoming profile's start list to
// recover it. The game's handoff carries the game key, which no leaving utility
// slot can, and this holds whether or not its sequence is still running (#873).
test('a switch never kills the prompt of the game itself (#782)', async () => {
  const sets = (activeProfileId: string) => ({
    activeProfileId,
    profiles: [
      { id: 'quiet', name: 'quiet', utilities: [utility('customapp1')] },
      { id: 'loud', name: 'loud', utilities: [utility('simhub')] }
    ]
  })
  await loadConfigModule({
    appPaths: APP_PATHS,
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    profiles: { ac: sets('quiet') }
  })
  state.registerActiveLaunch('ac')
  pendingHandoff('game', { gameKey: 'ac', appKey: 'ac', appPath: 'C:/Games/AssettoCorsa.exe' })
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', sets('loud'))

  // There IS something leaving, so this is a real switch and the cancel ran.
  expect(killedHosts).toEqual(['admin'])
})

// A tripwire rather than coverage: no current producer registers a handoff
// without a slot, but "unknown slot" must never collapse into "some key" if the
// key source is ever loosened (CodeRabbit on #842).
test('a handoff with no recorded slot is never killed by a switch (#842)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
  })
  pendingHandoff('no slot', { gameKey: 'ac', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', profileSet('loud', QUIET_TO_LOUD))

  expect(killedHosts).toEqual([])
})

// Ownership is decided by SLOT MEMBERSHIP, not by what the profile can launch
// right now. A handoff is created while the slot has an exe; clearing that exe
// in Settings before switching used to make the slot vanish from the outgoing
// profile entirely, so the switch found nothing leaving and approving the old
// prompt still started the executable recorded at launch time (Codex P2 on
// #842).
test('a slot whose path was cleared is still leaving (#842)', async () => {
  await loadConfigModule({
    // customapp1 has NO configured path, and is the slot with the pending prompt.
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
  })
  const acLaunch = state.registerActiveLaunch('ac')
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', profileSet('loud', QUIET_TO_LOUD))

  expect(killedHosts).toEqual(['admin'])
  expect(acLaunch.signal.aborted).toBe(true)
})

// Fire-and-forget protects a RUNNING app from being closed; it does not keep a
// departed profile's prompt alive (Codex P2 on #842).
test('a switch kills a leaving prompt even when the outgoing profile does not track (#842)', async () => {
  const untrackedQuiet = {
    activeProfileId: 'quiet',
    profiles: [
      { id: 'quiet', name: 'quiet', trackingEnabled: false, utilities: [utility('customapp1')] },
      { id: 'loud', name: 'loud', utilities: [utility('simhub')] }
    ]
  }
  await loadConfigModule({ appPaths: APP_PATHS, profiles: { ac: untrackedQuiet } })
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await saveProfile('ac', { ...untrackedQuiet, activeProfileId: 'loud' })

  expect(killedHosts).toEqual(['admin'])
})

// A save for a game that has never been switched (flat legacy profile, no
// `activeProfileId` on either side) must not throw or cancel.
test('a legacy flat profile save cancels nothing (#782)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: { simhub: true } }
  })
  pendingHandoff('simhub', { gameKey: 'ac', appKey: 'simhub', appPath: APP_PATHS.simhub })

  await saveProfile('ac', profileSet('loud', { loud: ['simhub'] }))

  expect(killedHosts).toEqual([])
})

// The bulk write gets the same departure rule, per game, so the two writes
// cannot disagree about a pending prompt (#841). Settings writes its whole copy
// of the profiles, which can carry an `activeProfileId` older than the one on
// disk; a game whose active profile does not move is left alone.
test('save-profiles kills the prompts a game leaves, and reports them once (#841)', async () => {
  const acc = profileSet('main', { main: ['customapp1'] })
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD), acc }
  })
  pendingHandoff('ac admin', {
    gameKey: 'ac',
    appKey: 'customapp1',
    appPath: APP_PATHS.customapp1
  })
  pendingHandoff('acc admin', {
    gameKey: 'acc',
    appKey: 'customapp1',
    appPath: APP_PATHS.customapp1
  })

  await invoke('save-profiles', { ac: profileSet('loud', QUIET_TO_LOUD), acc })

  expect(killedHosts).toEqual(['ac admin'])
  expect(pushedStrandedCounts()).toEqual([1])
})

// The case that must not regress: an ordinary Settings save moves no active
// profile, so it cancels nothing even when it drops an app from one.
test('save-profiles that moves no active profile kills nothing (#841)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', { quiet: ['customapp1', 'simhub'], loud: ['simhub'] }) }
  })
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  await invoke('save-profiles', {
    ac: profileSet('quiet', { quiet: ['simhub'], loud: ['simhub'] })
  })

  expect(killedHosts).toEqual([])
  expect(pushedStrandedCounts()).toEqual([])
})
