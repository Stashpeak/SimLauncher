import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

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
type SwitchClaimModule = typeof import('../../src/main/processes/switchClaim')

const sendToRenderer = vi.fn()
let state: StateModule
let switchClaim: SwitchClaimModule
// The handoffs whose host a cancel killed, by the name the test gave them.
const killedHosts: string[] = []
// The games a switch claim held each time the handler under test published.
const claimedAtPublish: string[][] = []
let nextHandoffId = 1

interface StoredState {
  profiles?: Record<string, unknown>
  appPaths?: Record<string, string>
  gamePaths?: Record<string, string>
  customSlots?: number
}

let storedState: StoredState = {}

/**
 * `extraProcesses` adds to, or replaces, what the mocked processes module
 * exports, for a test that also registers the launch handlers (#1178).
 */
async function loadConfigModule(
  initial: StoredState,
  extraProcesses: () => Record<string, unknown> = () => ({})
) {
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
  switchClaim = await import('../../src/main/processes/switchClaim')
  vi.doMock('../../src/main/migrator', () => ({ migrateProfilesToNamedSets: vi.fn() }))
  vi.doMock('../../src/main/processes', () => ({
    // Records which games a claim still held at each publish. The publish runs
    // its reconcile synchronously and skips a claimed game, so a commit that
    // publishes before ending its claim leaves the game's records behind (#840).
    publishRunningApps: vi.fn(async () => {
      claimedAtPublish.push([...switchClaim.getProfileSwitchTargets().keys()])
    }),
    abortActiveLaunches: state.abortActiveLaunches,
    cancelDepartingHandoffs: state.cancelDepartingHandoffs,
    cancelPendingElevatedHandoffs: state.cancelPendingElevatedHandoffs,
    // Real, for the same reason as the two above: the refusal is decided by
    // the registry the tests register launches into (#843). A stub would let
    // every test below pass whatever the guard does.
    isLaunchActiveForGame: state.isLaunchActiveForGame,
    // Real, so a test can hold a claim and see the commit free it (#987).
    commitProfileSwitch: switchClaim.commitProfileSwitch,
    getProfileSwitchCommitRefusal: switchClaim.getProfileSwitchCommitRefusal,
    isProfileSwitchActive: switchClaim.isProfileSwitchActive,
    releaseProfileSwitch: switchClaim.releaseProfileSwitch,
    ...extraProcesses()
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

/**
 * The two writes that switch a profile (#843). `save-profile` carries a whole
 * set and is what the editor's save and delete send; `set-active-profile`
 * carries only the id and is what the row's switch sends. Both run the same
 * departure, so every switch case below runs against both.
 */
const SWITCH_CHANNELS = ['save-profile', 'set-active-profile'] as const
type SwitchChannel = (typeof SWITCH_CHANNELS)[number]

// The counts `set-active-profile` returned. It returns them instead of pushing
// them: its one caller, the row's switch, says them in its own toast, and a
// pushed toast would overwrite that one in the live region (#879).
const returnedStrandedCounts: number[] = []

async function switchProfile(
  channel: SwitchChannel,
  gameKey: string,
  next: { activeProfileId: string }
): Promise<unknown> {
  if (channel === 'save-profile') return saveProfile(gameKey, next)
  const reply = await invoke('set-active-profile', gameKey, next.activeProfileId)
  const count = (reply as { strandedConsentPrompts?: number } | undefined)?.strandedConsentPrompts
  if (count !== undefined) returnedStrandedCounts.push(count)
  return reply
}

/**
 * The stranded-prompt counts a switch reported, the way its channel reports
 * them: `save-profile` pushes them, `set-active-profile` returns them and pushes
 * nothing (#879).
 */
function reportedStrandedCounts(channel: SwitchChannel): number[] {
  if (channel === 'save-profile') return pushedStrandedCounts()
  expect(pushedStrandedCounts()).toEqual([])
  return returnedStrandedCounts
}

function storedActiveProfileId(gameKey: string): unknown {
  return (storedState.profiles?.[gameKey] as { activeProfileId?: unknown } | undefined)
    ?.activeProfileId
}

function storeChangeNotices(): unknown[] {
  return sendToRenderer.mock.calls
    .filter(([channel]) => channel === 'store-config-changed')
    .map(([, payload]) => payload)
}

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
  claimedAtPublish.length = 0
  returnedStrandedCounts.length = 0
})

// A switch that leaves a slot behind while this game's launch is in flight is
// refused, and writes nothing (#843). It used to stop the whole sequence,
// entries the incoming profile keeps included, so the game never started. The
// renderer refuses it too, but its lock lives in renderer state that a reload
// or a list remount resets, so main has to be the one that cannot be talked
// past. Nothing else moves either: the launch runs on, its prompts survive,
// and no change notice goes out for a write that did not happen.
test.each(SWITCH_CHANNELS)(
  'a switch is refused while the game launches, and writes nothing (%s, #843)',
  async (channel) => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const acLaunch = state.registerActiveLaunch('ac')
    pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

    const reply = await switchProfile(channel, 'ac', profileSet('loud', QUIET_TO_LOUD))

    expect(reply).toMatchObject({
      success: false,
      reason: 'launch-active',
      error: expect.stringContaining('still launching')
    })
    expect(storedActiveProfileId('ac')).toBe('quiet')
    expect(acLaunch.signal.aborted).toBe(false)
    expect(killedHosts).toEqual([])
    expect(reportedStrandedCounts(channel)).toEqual([])
    expect(storeChangeNotices()).toEqual([])
  }
)

// Scoped to this game, both ways: another game's launch neither refuses the
// switch nor is stopped by it (#842, and #875 decision 9 item 4).
test.each(SWITCH_CHANNELS)(
  "another game's launch neither refuses a switch nor is stopped by it (%s, #842)",
  async (channel) => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const accLaunch = state.registerActiveLaunch('acc')

    const reply = await switchProfile(channel, 'ac', profileSet('loud', QUIET_TO_LOUD))

    expect(reply).toMatchObject({ success: true })
    expect(storedActiveProfileId('ac')).toBe('loud')
    expect(accLaunch.signal.aborted).toBe(false)
  }
)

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
test.each(SWITCH_CHANNELS)(
  'a switch kills only the prompt of an app the outgoing profile alone enabled (%s, #782)',
  async (channel) => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    pendingHandoff('leaving', {
      gameKey: 'ac',
      appKey: 'customapp1',
      appPath: APP_PATHS.customapp1
    })
    pendingHandoff('incoming', { gameKey: 'ac', appKey: 'simhub', appPath: APP_PATHS.simhub })
    pendingHandoff('other game', {
      gameKey: 'acc',
      appKey: 'customapp1',
      appPath: APP_PATHS.customapp1
    })

    await switchProfile(channel, 'ac', profileSet('loud', QUIET_TO_LOUD))

    expect(killedHosts).toEqual(['leaving'])
    // Killing the host leaves the consent dialog on screen, so the count has to
    // reach the renderer or the user is never told it is dead (#809).
    expect(reportedStrandedCounts(channel)).toEqual([1])
  }
)

// The count is what this save killed, not a shared tally somebody else may have
// left behind or may still need (#873). Two leaving prompts are reported as two;
// a second save of the same switch finds nothing left and reports nothing.
test.each(SWITCH_CHANNELS)(
  'a switch reports exactly the prompts it killed, once (%s, #873)',
  async (channel) => {
    const twoLeaving = { quiet: ['customapp1', 'crewchief'], loud: ['simhub'] }
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', twoLeaving) }
    })
    pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })
    pendingHandoff('crew', { gameKey: 'ac', appKey: 'crewchief', appPath: APP_PATHS.crewchief })

    await switchProfile(channel, 'ac', profileSet('loud', twoLeaving))
    await switchProfile(channel, 'ac', profileSet('quiet', twoLeaving))
    await switchProfile(channel, 'ac', profileSet('loud', twoLeaving))

    expect(killedHosts).toEqual(['admin', 'crew'])
    expect(reportedStrandedCounts(channel)).toEqual([2])
  }
)

// A host that already exited, whose callback simply has not run yet, was not
// killed, so its prompt is not stranded either and nothing may claim it was.
test.each(SWITCH_CHANNELS)(
  'a prompt whose host was already gone is not reported (%s, #873)',
  async (channel) => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    pendingHandoff(
      'exited',
      { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 },
      false
    )

    await switchProfile(channel, 'ac', profileSet('loud', QUIET_TO_LOUD))

    expect(reportedStrandedCounts(channel)).toEqual([])
  }
)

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
// leaving the launch in flight is not stopped either. Nor is the switch refused
// (#843): it stops nothing, so it is not a departure, and the write lands.
test.each(SWITCH_CHANNELS)(
  'a switch leaves a prompt alone when the incoming profile enables it too (%s, #782)',
  async (channel) => {
    const shared = { quiet: ['customapp1'], loud: ['customapp1', 'simhub'] }
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', shared) }
    })
    const acLaunch = state.registerActiveLaunch('ac')
    pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

    const reply = await switchProfile(channel, 'ac', profileSet('loud', shared))

    expect(killedHosts).toEqual([])
    expect(acLaunch.signal.aborted).toBe(false)
    expect(reply).toMatchObject({ success: true })
    expect(storedActiveProfileId('ac')).toBe('loud')
  }
)

// Two slots, one exe, different `appArgs` (#357). Comparing paths alone calls
// the outgoing slot retained because the incoming profile happens to run the
// same binary, so the old prompt survives and approving it launches that exe
// with the OUTGOING slot's arguments (Codex P1 on #782). And the other way:
// the retained slot's prompt on that same exe must survive.
test.each(SWITCH_CHANNELS)(
  'two slots on one exe: only the leaving slot loses its prompt (%s, #782)',
  async (channel) => {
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

    await switchProfile(channel, 'ac', sets('loud'))

    expect(killedHosts).toEqual(['leaving', 'leaving, older exe'])
    expect(reportedStrandedCounts(channel)).toEqual([2])
  }
)

// A switch never stops the game, so it must never kill the game's own prompt
// either: that would silently kill a game launch the user is still being
// prompted for, and the game is not in the incoming profile's start list to
// recover it. The game's handoff carries the game key, which no leaving utility
// slot can (#873). A prompt past its grace window outlives the sequence that
// raised it, so this is a switch with no launch in flight: one during the
// launch is refused before it reaches the cancel (#843).
test.each(SWITCH_CHANNELS)(
  'a switch never kills the prompt of the game itself (%s, #782)',
  async (channel) => {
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
    pendingHandoff('game', { gameKey: 'ac', appKey: 'ac', appPath: 'C:/Games/AssettoCorsa.exe' })
    pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

    await switchProfile(channel, 'ac', sets('loud'))

    // There IS something leaving, so this is a real switch and the cancel ran.
    expect(killedHosts).toEqual(['admin'])
  }
)

// A tripwire rather than coverage: no current producer registers a handoff
// without a slot, but "unknown slot" must never collapse into "some key" if the
// key source is ever loosened (CodeRabbit on #842).
test.each(SWITCH_CHANNELS)(
  'a handoff with no recorded slot is never killed by a switch (%s, #842)',
  async (channel) => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    pendingHandoff('no slot', { gameKey: 'ac', appPath: APP_PATHS.customapp1 })

    await switchProfile(channel, 'ac', profileSet('loud', QUIET_TO_LOUD))

    expect(killedHosts).toEqual([])
  }
)

// Ownership is decided by SLOT MEMBERSHIP, not by what the profile can launch
// right now. A handoff is created while the slot has an exe; clearing that exe
// in Settings before switching used to make the slot vanish from the outgoing
// profile entirely, so the switch found nothing leaving and approving the old
// prompt still started the executable recorded at launch time (Codex P2 on
// #842).
test.each(SWITCH_CHANNELS)(
  'a slot whose path was cleared is still leaving (%s, #842)',
  async (channel) => {
    await loadConfigModule({
      // customapp1 has NO configured path, and is the slot with the pending prompt.
      appPaths: { simhub: 'C:/Tools/SimHub.exe' },
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

    await switchProfile(channel, 'ac', profileSet('loud', QUIET_TO_LOUD))

    expect(killedHosts).toEqual(['admin'])
  }
)

// Fire-and-forget protects a RUNNING app from being closed; it does not keep a
// departed profile's prompt alive (Codex P2 on #842).
test.each(SWITCH_CHANNELS)(
  'a switch kills a leaving prompt even when the outgoing profile does not track (%s, #842)',
  async (channel) => {
    const untrackedQuiet = {
      activeProfileId: 'quiet',
      profiles: [
        { id: 'quiet', name: 'quiet', trackingEnabled: false, utilities: [utility('customapp1')] },
        { id: 'loud', name: 'loud', utilities: [utility('simhub')] }
      ]
    }
    await loadConfigModule({ appPaths: APP_PATHS, profiles: { ac: untrackedQuiet } })
    pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

    await switchProfile(channel, 'ac', { ...untrackedQuiet, activeProfileId: 'loud' })

    expect(killedHosts).toEqual(['admin'])
  }
)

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

// Settings writes its whole copy of the profiles, and that copy can carry an
// `activeProfileId` older than the one on disk: a switch that finished while
// Settings held a custom-slot removal (#843). Settings never chooses an active
// profile, so the stored one wins while it still exists. Writing the copy's id
// would undo the switch, and stop a launch or kill prompts the profile now
// active still needs.
test('save-profiles keeps the stored active profile over a stale copy (#843)', async () => {
  const acc = profileSet('main', { main: ['customapp1'] })
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('loud', QUIET_TO_LOUD), acc }
  })
  const acLaunch = state.registerActiveLaunch('ac')
  pendingHandoff('ac admin', {
    gameKey: 'ac',
    appKey: 'simhub',
    appPath: APP_PATHS.simhub
  })

  await invoke('save-profiles', { ac: profileSet('quiet', QUIET_TO_LOUD), acc })

  expect(storedActiveProfileId('ac')).toBe('loud')
  expect(killedHosts).toEqual([])
  expect(pushedStrandedCounts()).toEqual([])
  expect(acLaunch.signal.aborted).toBe(false)
})

// The departure that is left: the copy no longer has the stored active profile,
// so there is nothing to keep and its own id is used. That is still a switch,
// with the bulk write getting the same departure rule as save-profile, per
// game, so the two cannot disagree about a pending prompt (#841). Another game
// whose active profile does not move is left alone. Nothing is refused here,
// because refusing the whole write would drop a slot removal's renumbering of
// every other game (#843).
test('save-profiles without the stored active profile kills the prompts it leaves (#841)', async () => {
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

  await invoke('save-profiles', { ac: profileSet('loud', { loud: ['simhub'] }), acc })

  expect(storedActiveProfileId('ac')).toBe('loud')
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

// The row's switch commits through `set-active-profile`, which changes the
// stored `activeProfileId` and nothing else (#843). It used to save the whole
// set it had read before `switch-profile-apps`, seconds earlier, so an editor
// rename or delete that landed in between was undone. The reply carries the set
// as stored, so the row shows what is on disk without a second read.
test('set-active-profile changes only the active profile, and replies with the stored set (#843)', async () => {
  const stored = profileSet('quiet', QUIET_TO_LOUD)
  stored.profiles[1].name = 'Loud, renamed while the switch ran'
  await loadConfigModule({ appPaths: APP_PATHS, profiles: { ac: stored } })

  const reply = await invoke('set-active-profile', 'ac', 'loud')

  const expected = { ...stored, activeProfileId: 'loud' }
  expect(storedState.profiles?.ac).toEqual(expected)
  expect(reply).toEqual({ success: true, profileSet: expected })
  expect(storeChangeNotices()).toEqual([{ reason: 'save-profile', keys: ['profiles'] }])
})

// A profile deleted after the menu was drawn. Falling back to some other profile
// would switch to one the user never picked, so nothing is written, and the
// stored set comes back for the row to redraw from.
test('set-active-profile refuses a profile that no longer exists (#843)', async () => {
  const stored = profileSet('quiet', QUIET_TO_LOUD)
  await loadConfigModule({ appPaths: APP_PATHS, profiles: { ac: stored } })
  pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })

  const reply = await invoke('set-active-profile', 'ac', 'deleted')

  expect(reply).toEqual({ success: false, reason: 'profile-missing', profileSet: stored })
  expect(storedState.profiles?.ac).toEqual(stored)
  expect(killedHosts).toEqual([])
  expect(storeChangeNotices()).toEqual([])
})

// The refusal while the game launches carries the stored set as well, so the
// row can show the profile that is still active.
test('set-active-profile refused during a launch replies with the stored set (#843)', async () => {
  const stored = profileSet('quiet', QUIET_TO_LOUD)
  await loadConfigModule({ appPaths: APP_PATHS, profiles: { ac: stored } })
  state.registerActiveLaunch('ac')

  const reply = await invoke('set-active-profile', 'ac', 'loud')

  expect(reply).toMatchObject({ success: false, reason: 'launch-active', profileSet: stored })
})

// #987 criterion 3, #840: the switch's claim holds the game from the switch's
// close phase until this commit, because until the commit the store still names
// the profile being left. Once `set-active-profile` has answered, the store is
// the truth for that game whatever the answer was, so it ends the switch's own
// claim on every reply: a commit, a refusal while the game launches, and a
// profile that no longer exists. A refusal that kept the claim would hold the game for the
// whole backstop while the row has already given up.
//
// Only a refusal is an abandoned switch (#840): the running-apps scan judged
// the game by the incoming profile, the store kept the old one, and the
// renderer has to be told. A commit publishes by itself (`commitProfileSet`).
describe('set-active-profile ends the switch claim (#987)', () => {
  const owner = { id: 1, once: vi.fn() } as unknown as WebContents
  const abandoned = vi.fn()

  const held: [gameKey: string, token: string][] = []

  // The handler on the instance the test just loaded, as `running.ts` sets it
  // at load. Returns the token, which the row sends with its commit.
  function holdClaim(gameKey: string, incomingProfileId = 'loud'): string {
    abandoned.mockClear()
    switchClaim.setProfileSwitchAbandonedHandler(abandoned)
    const token = switchClaim.claimProfileSwitch(gameKey, owner, incomingProfileId)
    held.push([gameKey, token])
    return token
  }

  afterEach(() => {
    held.splice(0).forEach(([gameKey, token]) => switchClaim.releaseProfileSwitch(gameKey, token))
  })

  test('when it commits', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const token = holdClaim('ac')

    const reply = await invoke('set-active-profile', 'ac', 'loud', token)

    expect(reply).toMatchObject({ success: true })
    expect(switchClaim.isProfileSwitchInFlight('ac')).toBe(false)
    expect(abandoned).not.toHaveBeenCalled()
  })

  // Astra on #1176. The commit's publish runs its reconcile synchronously, and
  // that reconcile skips a game whose claim is held. A commit that published
  // first and ended its claim afterwards left the game unreconciled: with no
  // window subscribed, nothing else ran before the next scan, so a switch to a
  // profile with tracking off kept the records of the profile it left, and a
  // later Close Apps closed an app of an untracked profile (#591). So the
  // order is: write, end the claim, publish.
  test('and has ended it by the time it publishes', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const token = holdClaim('ac')

    await invoke('set-active-profile', 'ac', 'loud', token)

    expect(storedActiveProfileId('ac')).toBe('loud')
    expect(claimedAtPublish).toEqual([[]])
  })

  test('when it refuses because the game is launching', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    state.registerActiveLaunch('ac')
    const token = holdClaim('ac')

    const reply = await invoke('set-active-profile', 'ac', 'loud', token)

    expect(reply).toMatchObject({ success: false, reason: 'launch-active' })
    expect(switchClaim.isProfileSwitchInFlight('ac')).toBe(false)
    expect(abandoned).toHaveBeenCalledTimes(1)
  })

  test('when the profile no longer exists', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const token = holdClaim('ac', 'deleted')

    const reply = await invoke('set-active-profile', 'ac', 'deleted', token)

    expect(reply).toMatchObject({ success: false, reason: 'profile-missing' })
    expect(switchClaim.isProfileSwitchInFlight('ac')).toBe(false)
    expect(abandoned).toHaveBeenCalledTimes(1)
  })

  test("and leaves another game's claim alone", async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const token = holdClaim('acc')

    await invoke('set-active-profile', 'ac', 'loud', token)

    expect(switchClaim.isProfileSwitchInFlight('acc')).toBe(true)
  })
})

// Astra on #1176. The commit used to write first and look at its token
// afterwards, so the token protected the claim and not the store. Every commit
// below wrote a profile the game's current switch was not moving to, and the
// write also cancelled the leaving profile's pending consent prompt (#782).
//
// Main refuses a second switch of a game whose claim is held, but a claim can
// end before its commit arrives (its backstop, its window going away), and a
// newer switch may claim the game in between; the replaced claims below stand
// in for that. A switch with nothing to move never claims, so its commit
// carries no token.
//
// So a commit is checked before anything is written or cancelled: with a token,
// it must be the game's current claim, moving to this profile; without one, no
// claim may hold the game. A refused one is told why, and leaves a newer claim
// held.
describe('set-active-profile refuses a commit that is not the current switch (#840)', () => {
  const owner = { id: 1, once: vi.fn() } as unknown as WebContents
  const abandoned = vi.fn()
  const held: [gameKey: string, token: string][] = []

  function holdClaim(gameKey: string, incomingProfileId: string): string {
    switchClaim.setProfileSwitchAbandonedHandler(abandoned)
    const token = switchClaim.claimProfileSwitch(gameKey, owner, incomingProfileId)
    held.push([gameKey, token])
    return token
  }

  afterEach(() => {
    held.splice(0).forEach(([gameKey, token]) => switchClaim.releaseProfileSwitch(gameKey, token))
    abandoned.mockClear()
  })

  // Each returns the arguments of the stale commit, after setting up what
  // makes it stale, and the claim that should still hold the game afterwards.
  const STALE_COMMITS: [
    label: string,
    arrange: () => Promise<{ args: unknown[]; heldFor?: string }>
  ][] = [
    [
      "an older switch's, while a newer switch of the game holds its claim",
      async () => {
        const older = holdClaim('ac', 'loud')
        holdClaim('ac', 'quiet')
        return { args: ['loud', older], heldFor: 'quiet' }
      }
    ],
    [
      "an older switch's, after the newer switch committed",
      async () => {
        const older = holdClaim('ac', 'loud')
        const newer = holdClaim('ac', 'quiet')
        await invoke('set-active-profile', 'ac', 'quiet', newer)
        return { args: ['loud', older] }
      }
    ],
    [
      'one with no token, while a switch of the game holds its claim',
      async () => {
        holdClaim('ac', 'quiet')
        return { args: ['loud'], heldFor: 'quiet' }
      }
    ],
    [
      'one whose claim already ended',
      async () => {
        const token = holdClaim('ac', 'loud')
        switchClaim.releaseProfileSwitch('ac', token)
        abandoned.mockClear()
        return { args: ['loud', token] }
      }
    ],
    [
      'one whose claim is moving to another profile',
      async () => {
        const token = holdClaim('ac', 'quiet')
        return { args: ['loud', token] }
      }
    ]
  ]

  test.each(STALE_COMMITS)(
    'is refused, writes nothing and cancels nothing: %s',
    async (_label, arrange) => {
      await loadConfigModule({
        appPaths: APP_PATHS,
        profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
      })
      pendingHandoff('admin', {
        gameKey: 'ac',
        appKey: 'customapp1',
        appPath: APP_PATHS.customapp1
      })
      const { args, heldFor } = await arrange()
      const storedBefore = structuredClone(storedState.profiles)
      const noticesBefore = storeChangeNotices().length

      const reply = await invoke('set-active-profile', 'ac', ...args)

      expect(reply).toMatchObject({
        success: false,
        reason: 'switch-superseded',
        error: expect.stringMatching(/\S/),
        profileSet: storedBefore?.ac
      })
      expect(storedState.profiles).toEqual(storedBefore)
      expect(killedHosts).toEqual([])
      expect(storeChangeNotices()).toHaveLength(noticesBefore)
      expect(switchClaim.getProfileSwitchTargets().get('ac')).toBe(heldFor)
    }
  )

  // Its own claim, so nothing else will end it: held, it would keep the game
  // judged by a profile nobody commits until the backstop fires. Ended as an
  // abandoned switch, so the scan goes back to the stored profile.
  test('ends its own claim when the claim is moving to another profile', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const token = holdClaim('ac', 'quiet')

    await invoke('set-active-profile', 'ac', 'loud', token)

    expect(switchClaim.isProfileSwitchInFlight('ac')).toBe(false)
    expect(abandoned).toHaveBeenCalledTimes(1)
  })

  // Somebody else's claim, or none: nothing to end, and nothing to republish.
  test('leaves a newer claim held without republishing', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    const older = holdClaim('ac', 'loud')
    const newer = holdClaim('ac', 'quiet')

    await invoke('set-active-profile', 'ac', 'loud', older)
    await invoke('set-active-profile', 'ac', 'loud')

    expect(abandoned).not.toHaveBeenCalled()
    expect(claimedAtPublish).toEqual([])
    const committed = await invoke('set-active-profile', 'ac', 'quiet', newer)
    expect(committed).toMatchObject({ success: true })
    expect(switchClaim.isProfileSwitchInFlight('ac')).toBe(false)
  })

  // Control: a switch that never claimed, with no other switch of the game
  // running, commits as before.
  test('control: a commit with no token commits while nothing holds the game', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    holdClaim('acc', 'other')

    const reply = await invoke('set-active-profile', 'ac', 'loud')

    expect(reply).toMatchObject({ success: true })
    expect(storedActiveProfileId('ac')).toBe('loud')
  })
})

// Astra on #1176, #1178. While a switch's claim holds the game, nothing else
// changes its active profile: the switch's commit lands afterwards and wrote
// its own profile over the choice. Reproduced in a row that remounted
// mid-switch, for a profile created and made active and for a delete that puts
// another in its place. An edit or a rename keeps the active id and goes
// through. `save-profiles` keeps the stored id already (#1131), so it is not
// asked.
describe('save-profile while a switch holds the game (#840)', () => {
  const owner = { id: 1, once: vi.fn() } as unknown as WebContents
  const held: [gameKey: string, token: string][] = []

  function holdClaim(gameKey: string, incomingProfileId: string): void {
    held.push([gameKey, switchClaim.claimProfileSwitch(gameKey, owner, incomingProfileId)])
  }

  afterEach(() => {
    held.splice(0).forEach(([gameKey, token]) => switchClaim.releaseProfileSwitch(gameKey, token))
  })

  const withFresh = {
    ...profileSet('fresh', { ...QUIET_TO_LOUD, fresh: ['customapp1'] })
  }

  test.each([
    ['a profile created and made active', withFresh],
    ['a delete that puts another profile in place', profileSet('loud', { loud: ['simhub'] })]
  ])('is refused, and writes nothing, for %s', async (_label, next) => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    pendingHandoff('admin', { gameKey: 'ac', appKey: 'customapp1', appPath: APP_PATHS.customapp1 })
    holdClaim('ac', 'loud')
    const storedBefore = structuredClone(storedState.profiles)

    const reply = await saveProfile('ac', next)

    expect(reply).toEqual({
      success: false,
      reason: 'switch-active',
      error: expect.stringMatching(/profile switch is still finishing/)
    })
    expect(storedState.profiles).toEqual(storedBefore)
    expect(killedHosts).toEqual([])
    expect(storeChangeNotices()).toEqual([])
    expect(switchClaim.getProfileSwitchTargets().get('ac')).toBe('loud')
  })

  test('goes through for an edit or rename that keeps the active profile', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    holdClaim('ac', 'loud')
    const renamed = profileSet('quiet', { ...QUIET_TO_LOUD, extra: [] })
    renamed.profiles[0].name = 'Quiet, renamed'

    const reply = await saveProfile('ac', renamed)

    expect(reply).toMatchObject({ success: true })
    expect(storedState.profiles?.ac).toMatchObject({
      activeProfileId: 'quiet',
      profiles: expect.arrayContaining([expect.objectContaining({ name: 'Quiet, renamed' })])
    })
  })

  test("goes through while only another game's switch is held", async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
    })
    holdClaim('acc', 'other')

    const reply = await saveProfile('ac', withFresh)

    expect(reply).toMatchObject({ success: true })
    expect(storedActiveProfileId('ac')).toBe('fresh')
  })
})

// Astra on #1176, #1178. The switch registers its launch controller, reads the
// process list and closes the leaving apps, and only then takes its claim. A
// check that asked only the claim let a row that remounted mid-switch create a
// profile and make it active, or commit a token-less switch, in those seconds,
// and the switch's commit then wrote its own profile over that choice. So the
// active profile is protected from the switch's registration to its commit.
// The launch handlers run for real here over the same store; the process read
// and the kill are held open at the moment each shape lands.
describe('a switch protects the active profile from its registration (#1178)', () => {
  type Phase = 'scan' | 'kill'
  let phase: Phase = 'scan'
  let reached: () => void = () => {}
  let resume: () => void = () => {}
  let reachedGate: Promise<void> = Promise.resolve()
  let gate: Promise<void> = Promise.resolve()

  function armGate(at: Phase): void {
    phase = at
    reachedGate = new Promise((resolve) => (reached = resolve))
    gate = new Promise((resolve) => (resume = resolve))
  }

  // The real claim and launch registry, with the process reads and the kill
  // the switch goes through stubbed: the process read stops while the switch's
  // controller is registered, the kill stops when the phase says so.
  const switchProcesses = () => ({
    ...state,
    ...switchClaim,
    isAnyLaunchActive: () => false,
    getLaunchSettleRefusal: () => undefined,
    getLaunchSettleRemainingMs: () => 0,
    mayRunElevated: () => false,
    isLaunchAwaitingElevation: () => false,
    getPendingHandoffsForSlots: () => [],
    readRunningProcessNames: async () => {
      if (phase === 'scan' && state.isLaunchActiveForGame('ac')) {
        reached()
        await gate
      }
      return { processNames: new Set(['admin tool.exe']), succeeded: true }
    },
    resolveRunningConfiguredPaths: async () => new Set([APP_PATHS.customapp1]),
    killProfileApps: async () => {
      if (phase === 'kill') {
        reached()
        await gate
      }
      return { success: true, closedPaths: [APP_PATHS.customapp1], failures: [] }
    },
    launchProfileApps: async () => ({ success: true, launchedCount: 1 }),
    // No race runs, so the plan leaves out apps that wait for the game (#987).
    isGameWatcherInSession: () => false
  })

  const ORIGINAL = profileSet('orig', {
    orig: ['customapp1'],
    other: ['customapp1'],
    target: ['simhub']
  })

  // Wrapped, because an async function that returned the pending switch itself
  // would make its caller wait for the switch to finish.
  async function startSwitch(): Promise<{
    switching: Promise<{ success: boolean; switchClaim?: string }>
  }> {
    await loadConfigModule(
      { gamePaths: { ac: 'C:/Tools/AC.exe' }, appPaths: APP_PATHS, profiles: { ac: ORIGINAL } },
      switchProcesses
    )
    const { registerLaunchHandlers } = await import('../../src/main/ipc/launch')
    registerLaunchHandlers()
    const plan = (await invoke('get-profile-switch-diff', 'ac', 'orig', 'target')) as {
      close: { id: string }[]
    }
    expect(plan.close).toHaveLength(1)
    const { __ipcHandlers } = await import('electron')
    const switching = (__ipcHandlers as Record<string, MockIpcHandler>)['switch-profile-apps'](
      { sender: { id: 99, once: vi.fn() } },
      'ac',
      'orig',
      'target',
      plan.close.map((entry) => entry.id)
    ) as Promise<{ success: boolean; switchClaim?: string }>
    await Promise.race([
      reachedGate,
      switching.then((reply) => {
        throw new Error(`The switch ended before the gate: ${JSON.stringify(reply)}`)
      })
    ])
    return { switching }
  }

  const createdAndActive = () => {
    const fresh = { ...structuredClone(ORIGINAL.profiles[0]), id: 'fresh', name: 'New Profile' }
    return { ...ORIGINAL, activeProfileId: 'fresh', profiles: [...ORIGINAL.profiles, fresh] }
  }

  test.each([
    ['a profile created and made active while the switch reads the process list', 'scan'],
    ['a profile created and made active while the switch closes apps', 'kill'],
    ['a commit with no token while the switch closes apps', 'kill']
  ] as const)('refuses %s', async (label, at) => {
    armGate(at)
    const { switching } = await startSwitch()

    const write = label.startsWith('a commit')
      ? await invoke('set-active-profile', 'ac', 'other')
      : await saveProfile('ac', createdAndActive())
    const chosen = storedActiveProfileId('ac')
    resume()
    const reply = await switching
    const committed = await invoke('set-active-profile', 'ac', 'target', reply.switchClaim)

    expect(write).toMatchObject({ success: false })
    expect(chosen).toBe('orig')
    expect(reply).toMatchObject({ success: true, switchClaim: expect.any(String) })
    expect(committed).toMatchObject({ success: true })
    expect(storedActiveProfileId('ac')).toBe('target')
  })

  // Control: an ordinary launch is not a switch, and a copy made active
  // during it goes through as before.
  test('control: a profile created and made active during an ordinary launch is saved', async () => {
    await loadConfigModule({
      appPaths: APP_PATHS,
      profiles: { ac: profileSet('orig', { orig: ['customapp1'], target: ['simhub'] }) }
    })
    const launch = state.registerActiveLaunch('ac')

    const saved = await saveProfile(
      'ac',
      profileSet('fresh', { orig: ['customapp1'], target: ['simhub'], fresh: ['customapp1'] })
    )
    state.unregisterActiveLaunch('ac', launch)

    expect(saved).toMatchObject({ success: true })
    expect(storedActiveProfileId('ac')).toBe('fresh')
  })
})

// A game with no stored set yet (a legacy flat profile, or none at all) has no
// named profile to switch to. Nothing is invented for it.
test.each([
  ['a legacy flat profile', { simhub: true }],
  ['no stored entry', undefined]
])('set-active-profile with %s writes nothing (#843)', async (_label, entry) => {
  await loadConfigModule({ appPaths: APP_PATHS, profiles: entry ? { ac: entry } : {} })

  const reply = await invoke('set-active-profile', 'ac', 'loud')

  expect(reply).toMatchObject({ success: false, reason: 'profile-missing' })
  expect(storedState.profiles?.ac).toEqual(entry)
  expect(storeChangeNotices()).toEqual([])
})

// What every save-profile caller now reads: a plain reply on success, and on a
// refusal main's own sentence, so no caller has to compose one.
test('save-profile replies success on a write that lands (#843)', async () => {
  await loadConfigModule({
    appPaths: APP_PATHS,
    profiles: { ac: profileSet('quiet', QUIET_TO_LOUD) }
  })

  await expect(saveProfile('ac', profileSet('loud', QUIET_TO_LOUD))).resolves.toEqual({
    success: true
  })
})
