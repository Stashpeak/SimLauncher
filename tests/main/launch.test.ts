import type { WebContents } from 'electron'
import { beforeEach, expect, test, vi } from 'vitest'

import type { ProfileLaunchEntry } from '../../src/main/processes/types'

type ElectronMockShape = typeof import('./electronMock')

async function loadElectronMock(): Promise<ElectronMockShape> {
  // Use the same `electron` alias as production code so the IPC-handler map
  // we read from is the one the handler registration writes to. Resolved
  // fresh each call so it picks up the post-`vi.resetModules()` instance.
  return (await import('electron')) as unknown as ElectronMockShape
}

type LaunchFailureResult = { success: false; error: string }

type ProfileLaunchInput = string | ProfileLaunchEntry

const mocks = vi.hoisted(() => ({
  storeData: { gamePaths: {} as Record<string, string> },
  buildNamedProfileLaunchEntries: vi.fn<
    (gameKey: string, profileId: string) => ProfileLaunchEntry[]
  >(() => []),
  buildActiveProfileLaunchEntries: vi.fn<(gameKey: string) => ProfileLaunchEntry[]>(() => []),
  readRunningProcessNames: vi.fn<() => Promise<{ processNames: Set<string>; succeeded: boolean }>>(
    async () => ({ processNames: new Set<string>(), succeeded: true })
  ),
  launchProfileApps: vi.fn<
    (
      sender: WebContents,
      gameKey: string,
      entries: ProfileLaunchInput[],
      options?: { controller?: AbortController }
    ) => Promise<unknown>
  >(async () => ({ success: true, launchedCount: 0, skippedCount: 0 })),
  killProfileApps: vi.fn<
    (
      gameKey: string,
      entries: ProfileLaunchEntry[],
      options?: { except?: AbortController }
    ) => Promise<unknown>
  >(async () => ({
    success: true,
    closedCount: 0,
    failedCount: 0,
    failures: []
  }))
}))

vi.mock('../../src/main/store', () => ({
  KNOWN_GAME_KEYS: new Set(['ac', 'acc']),
  store: {
    get: vi.fn((key: string, fallback?: unknown) => {
      if (key === 'gamePaths') {
        return mocks.storeData.gamePaths ?? fallback
      }
      return fallback
    })
  },
  getStoredStringRecord: vi.fn((key: string) => {
    const value = (mocks.storeData as Record<string, unknown>)[key]
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : {}
  })
}))

// `getProfileLaunchEntryId` is re-implemented here because this suite mocks the
// module that owns it. That makes it a COPY: these tests prove `ipc/launch.ts`
// is wired to an identity function, not that the identity rule is right. The
// rule itself is pinned against the real module in profiles.test.ts.
vi.mock('../../src/main/profiles', () => ({
  getNamedProfileLeavingKeys: () => [],
  hasStoredNamedProfile: () => true,
  // No profile here has an app that waits for the game (#987), so Launch takes
  // the path it always took; the two-phase flow is pinned in ipcLaunch.test.ts.
  getActiveProfileForGame: () => undefined,
  hasGameRunningUtilities: () => false,
  getProfileLaunchEntryId: (entry: { key: string; path: string }) =>
    `${entry.key} ${entry.path.toLowerCase().replace(/\\/g, '/')}`,
  buildActiveProfileLaunchEntries: (gameKey: string) =>
    mocks.buildActiveProfileLaunchEntries(gameKey),
  buildNamedProfileLaunchEntries: (gameKey: string, profileId: string) =>
    mocks.buildNamedProfileLaunchEntries(gameKey, profileId)
}))

vi.mock('../../src/main/processes', async () => {
  // registerActiveLaunch/unregisterActiveLaunch are backed by the REAL
  // src/main/processes/state.ts implementation rather than bare vi.fn()
  // stubs — the switch-profile-apps tests below assert on the exact
  // controller threaded through killProfileApps' `except` option and
  // launchProfileApps' `controller` option (#716), which needs a real
  // AbortController, not a mock return value.
  const state = await vi.importActual<typeof import('../../src/main/processes/state')>(
    '../../src/main/processes/state'
  )

  return {
    readRunningProcessNames: () => mocks.readRunningProcessNames(),
    launchProfileApps: (
      sender: WebContents,
      gameKey: string,
      entries: ProfileLaunchInput[],
      options?: { controller?: AbortController }
    ) => mocks.launchProfileApps(sender, gameKey, entries, options),
    killProfileApps: (
      gameKey: string,
      entries: ProfileLaunchEntry[],
      options?: { except?: AbortController }
    ) => mocks.killProfileApps(gameKey, entries, options),
    killLaunchedApps: vi.fn(),
    getRunningApps: vi.fn(),
    // A COPY of the name-only half of the real helper. These tests are about
    // the same-exe key swap (#357), which turns on entry IDENTITY and not on
    // where the exe lives, so they model the tasklist the way it really is: a
    // set of names. The #674 path rule is pinned against the real
    // implementation in configuredPathState.test.ts, and its wiring into these
    // handlers in ipcLaunch.test.ts.
    resolveRunningConfiguredPaths: async (processNames: Set<string>, appPaths: string[]) =>
      new Set(
        appPaths.filter((appPath) =>
          processNames.has(appPath.split(/[\\/]/).pop()?.toLowerCase() ?? '')
        )
      ),
    subscribeRunningApps: vi.fn(),
    unsubscribeRunningApps: vi.fn(),
    registerActiveLaunch: state.registerActiveLaunch,
    unregisterActiveLaunch: state.unregisterActiveLaunch,
    cancelDepartingHandoffs: state.cancelDepartingHandoffs,
    isLaunchAwaitingElevation: state.isLaunchAwaitingElevation,
    getPendingHandoffsForSlots: state.getPendingHandoffsForSlots,
    // These tests never simulate a concurrent in-flight launch, so the
    // handlers' eviction guard (#716 review finding) always passes. The
    // registry half of the gate reads the real (empty-at-handler-entry)
    // registry, so it passes too.
    isAnyLaunchActive: () => false,
    // No settle window either; ipcLaunch.test.ts covers the refusal (#875).
    getLaunchSettleRefusal: () => undefined,
    getLaunchSettleRemainingMs: () => 0,
    hasOtherActiveLaunchControllers: state.hasOtherActiveLaunchControllers,
    // The switch's claim (#987) is pinned in ipcLaunch.test.ts and
    // profileSwitchClaim.test.ts; these tests are about which entries move.
    claimProfileSwitch: () => 'switch-claim',
    armProfileSwitchBackstop: () => {},
    releaseProfileSwitch: () => {},
    getProfileSwitchLaunchRefusal: () => undefined,
    beginProfileSwitch: () => () => {},
    // No game watcher is armed in these tests (#987).
    isGameWatcherInSession: () => false,
    armLaunchWatcher: vi.fn(),
    getCloseAppsEpoch: () => 0,
    invalidateProcessNameCache: vi.fn()
  }
})

vi.mock('../../src/main/utils', () => {
  const normalizePathForComparison = (p: unknown) =>
    typeof p === 'string' ? p.trim().toLowerCase().replace(/\\/g, '/') : ''
  return {
    getExeName: (p: string) => p.split(/[\\/]/).pop()?.toLowerCase() ?? '',
    // Shape only: these tests are about slot identity, and every fixture path
    // stands for an exe that exists. The plan's missing-exe rule (#876) is
    // pinned in ipcLaunch.test.ts.
    isValidExePath: (p: unknown) => typeof p === 'string' && /\.exe$/i.test(p.trim()),
    normalizePathForComparison,
    pathsEqual: (a: unknown, b: unknown) => {
      const normA = normalizePathForComparison(a)
      const normB = normalizePathForComparison(b)
      return normA.length > 0 && normB.length > 0 && normA === normB
    }
  }
})

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  const { clearIpcHandlers } = await loadElectronMock()
  clearIpcHandlers()
  mocks.storeData = { gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' } }
  mocks.buildNamedProfileLaunchEntries.mockReset()
  mocks.buildActiveProfileLaunchEntries.mockReset()
  mocks.readRunningProcessNames.mockReset()
  mocks.readRunningProcessNames.mockResolvedValue({
    processNames: new Set<string>(),
    succeeded: true
  })
  mocks.launchProfileApps.mockReset()
  mocks.launchProfileApps.mockResolvedValue({
    success: true,
    launchedCount: 0,
    skippedCount: 0
  })
  mocks.killProfileApps.mockReset()
  mocks.killProfileApps.mockResolvedValue({
    success: true,
    closedCount: 0,
    failedCount: 0,
    failures: []
  })
})

async function validate(gameKey: unknown) {
  const { validateGameKey } = await import('../../src/main/ipc/launch')
  return validateGameKey(gameKey) as LaunchFailureResult | undefined
}

test.each([
  'launch-profile',
  'relaunch-missing-profile',
  'get-profile-switch-diff',
  'switch-profile-apps',
  'kill-launched-apps'
])('%s rejects non-string gameKey arguments', async (channel) => {
  expect(channel).toBeTruthy()
  await expect(validate(42)).resolves.toEqual({
    success: false,
    error: 'Invalid argument'
  })
})

test.each([
  'launch-profile',
  'relaunch-missing-profile',
  'get-profile-switch-diff',
  'switch-profile-apps',
  'kill-launched-apps'
])('%s rejects unknown gameKey arguments', async (channel) => {
  expect(channel).toBeTruthy()
  await expect(validate('unknown')).resolves.toEqual({
    success: false,
    error: 'Unknown game key'
  })
})

test('validateGameKey accepts known game keys even when no matching game path is stored', async () => {
  mocks.storeData = { gamePaths: {} }

  await expect(validate('acc')).resolves.toBeUndefined()
})

test('validateGameKey rejects user-injected game path keys that are not known games', async () => {
  mocks.storeData = { gamePaths: { injected: 'C:/Games/Injected.exe' } }

  await expect(validate('injected')).resolves.toEqual({
    success: false,
    error: 'Unknown game key'
  })
})

test('validateProfileIds rejects non-string from-profile ids', async () => {
  const { validateProfileIds } = await import('../../src/main/ipc/launch')

  expect(validateProfileIds(42, 'race')).toEqual({
    success: false,
    error: 'Invalid argument'
  })
})

test('validateProfileIds rejects non-string to-profile ids', async () => {
  const { validateProfileIds } = await import('../../src/main/ipc/launch')

  expect(validateProfileIds('base', {})).toEqual({
    success: false,
    error: 'Invalid argument'
  })
})

test('validateProfileIds accepts string profile ids', async () => {
  const { validateProfileIds } = await import('../../src/main/ipc/launch')

  expect(validateProfileIds('base', 'race')).toBeUndefined()
})

// The leaving slot of the two tests below, as the confirmation hands it to the
// switch: the user confirmed closing it (#879).
const LEAVING_SLOT_ID = 'customapp1 c:/tools/shared utility.exe'

test('switch-profile-apps stops and relaunches when a slot moves to a new key but keeps the same exe', async () => {
  // Regression for #397: after the #357 key-based arg refactor, switching a
  // utility from one slot/key to another while keeping the same .exe used to
  // be treated as "no change" because the diff only compared paths. The
  // process kept running with the outgoing slot's args. Now we diff on
  // {key, path}, so the outgoing process is stopped and the incoming slot is
  // launched with its own args.
  mocks.buildNamedProfileLaunchEntries.mockImplementation((_game, profileId) => {
    if (profileId === 'from') {
      return [{ key: 'customapp1', path: 'C:/Tools/Shared Utility.exe' }]
    }
    if (profileId === 'to') {
      return [{ key: 'customapp2', path: 'C:/Tools/Shared Utility.exe' }]
    }
    return []
  })
  mocks.readRunningProcessNames
    .mockResolvedValueOnce({ processNames: new Set(['shared utility.exe']), succeeded: true })
    .mockResolvedValueOnce({ processNames: new Set<string>(), succeeded: true })

  const { registerLaunchHandlers } = await import('../../src/main/ipc/launch')
  registerLaunchHandlers()

  const { __ipcHandlers } = await loadElectronMock()
  const handler = __ipcHandlers['switch-profile-apps']
  const sender = { isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
  await handler({ sender } as never, 'ac', 'from', 'to', [LEAVING_SLOT_ID])

  // The whole ENTRY, not the bare path. This test is the same-exe slot move, so
  // it is exactly the case where flattening to a path loses the only thing that
  // tells the leaving slot from the retained one, and the kill's handoff
  // cancellation then takes out both (Codex P2 on #842).
  expect(mocks.killProfileApps).toHaveBeenCalledWith(
    'ac',
    [{ key: 'customapp1', path: 'C:/Tools/Shared Utility.exe' }],
    expect.objectContaining({ except: expect.any(AbortController) })
  )
  expect(mocks.launchProfileApps).toHaveBeenCalledWith(
    sender,
    'ac',
    [{ key: 'customapp2', path: 'C:/Tools/Shared Utility.exe' }],
    expect.objectContaining({ controller: expect.any(AbortController) })
  )
})

test('switch-profile-apps relaunches the incoming slot even when its exe is still in tasklist after the kill', async () => {
  // Edge case of the same regression: a same-exe slot swap stops the old
  // process, but the tasklist recheck immediately afterwards may still
  // briefly report the image as running. The handler must still launch the
  // incoming slot — otherwise the old args remain effectively active until
  // the next launch attempt. We rely on `stoppedExeNames` to override the
  // "already running" skip when that exe was just stopped.
  mocks.buildNamedProfileLaunchEntries.mockImplementation((_game, profileId) => {
    if (profileId === 'from') {
      return [{ key: 'customapp1', path: 'C:/Tools/Shared Utility.exe' }]
    }
    if (profileId === 'to') {
      return [{ key: 'customapp2', path: 'C:/Tools/Shared Utility.exe' }]
    }
    return []
  })
  mocks.readRunningProcessNames
    .mockResolvedValueOnce({ processNames: new Set(['shared utility.exe']), succeeded: true })
    .mockResolvedValueOnce({ processNames: new Set(['shared utility.exe']), succeeded: true })

  const { registerLaunchHandlers } = await import('../../src/main/ipc/launch')
  registerLaunchHandlers()

  const { __ipcHandlers } = await loadElectronMock()
  const handler = __ipcHandlers['switch-profile-apps']
  const sender = { isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
  await handler({ sender } as never, 'ac', 'from', 'to', [LEAVING_SLOT_ID])

  expect(mocks.launchProfileApps).toHaveBeenCalledWith(
    sender,
    'ac',
    [{ key: 'customapp2', path: 'C:/Tools/Shared Utility.exe' }],
    expect.objectContaining({ controller: expect.any(AbortController) })
  )
})

test('switch-profile-apps treats unchanged {key, path} entries as no-op', async () => {
  // Sanity check: if the SAME slot/key points at the SAME exe in both
  // profiles, the handler should not kill or relaunch anything.
  mocks.buildNamedProfileLaunchEntries.mockImplementation(() => [
    { key: 'customapp1', path: 'C:/Tools/Shared Utility.exe' }
  ])
  mocks.readRunningProcessNames.mockResolvedValue({
    processNames: new Set(['shared utility.exe']),
    succeeded: true
  })

  const { registerLaunchHandlers } = await import('../../src/main/ipc/launch')
  registerLaunchHandlers()

  const { __ipcHandlers } = await loadElectronMock()
  const handler = __ipcHandlers['switch-profile-apps']
  const sender = { isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
  await handler({ sender } as never, 'ac', 'from', 'to')

  expect(mocks.killProfileApps).not.toHaveBeenCalled()
  expect(mocks.launchProfileApps).not.toHaveBeenCalled()
})
