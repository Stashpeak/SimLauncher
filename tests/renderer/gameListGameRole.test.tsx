/**
 * What GameList hands each row: the strip (companions only) and the game status
 * (the green dot, plus a stuck warning to dismiss). Both are split by the `role`
 * main sets on every running entry (#874, #932, #946).
 *
 * The split used to be a path comparison against the game path configured NOW,
 * which went wrong two ways:
 * - Repointing a running game's path in Settings dropped the game into its own
 *   strip and put the dot out (#874).
 * - A "Secondary executables to watch" entry, which is the game under another
 *   name (AC's `acs.exe` behind Content Manager, the child of a launcher stub),
 *   could never equal the path. It showed as a companion chip next to a dark
 *   dot, and the row offered a Close Apps that could never close it (#946,
 *   #947).
 *
 * GameRow is replaced by a probe that records its props, so these assert the
 * hand-off itself rather than one rendering of it.
 */

import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const getSettingsMock = vi.fn()

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: (...args: unknown[]) => getSettingsMock(...args),
  getMissingGamePaths: vi.fn().mockResolvedValue([]),
  onStoreConfigChanged: () => () => {}
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  getFileIcon: vi.fn().mockResolvedValue(null),
  onAppLaunchError: () => () => {},
  onProcessNameMismatchWarning: () => () => {},
  onStrandedConsentPrompts: () => () => {}
}))

const runningAppsMock = vi.fn()
vi.mock('../../src/renderer/src/hooks/useRunningApps', () => ({
  useRunningApps: () => runningAppsMock()
}))

vi.mock('../../src/renderer/src/hooks/useLaunchBlock', () => ({
  useLaunchBlock: () => ({
    getRowLaunchState: () => ({ phase: 'idle', isOwnGame: false, settleUntil: null }),
    launchLock: { run: vi.fn(), read: vi.fn() }
  })
}))

interface RowProbe {
  runningAppIcons: { path: string }[]
  isGameRunning: boolean
  gameStatusWarning?: string
  gameStatusDismissPath?: string
}
const rowProps = new Map<string, RowProbe>()
vi.mock('../../src/renderer/src/components/game-list/GameRow', () => ({
  GameRow: (props: RowProbe & { game: { key: string } }) => {
    rowProps.set(props.game.key, props)
    return null
  }
}))

import { GameList } from '../../src/renderer/src/components/GameList'
import { NotifyProvider } from '../../src/renderer/src/components/Notify'
import {
  AppsContext,
  type AppsContextValue
} from '../../src/renderer/src/components/settings/AppsContext'
import {
  GamesContext,
  type GamesContextValue
} from '../../src/renderer/src/components/settings/GamesContext'
import { getUtilities } from '../../src/renderer/src/lib/config'
import type { RunningApp } from '../../src/renderer/src/hooks/useRunningApps'

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

// AC set up the natural way: Content Manager as the game path, the sim itself
// under "Secondary executables to watch".
const CONTENT_MANAGER = 'C:\\Games\\AC\\Content Manager.exe'
const SIMHUB = 'C:\\Apps\\SimHub\\SimHubWPF.exe'

const APPS_VALUE: AppsContextValue = {
  appPaths: {},
  appNames: {},
  appArgs: {},
  appIcons: {},
  utilityIcons: {},
  iconLoadErrors: new Set(),
  customSlots: 1,
  utilities: getUtilities(1),
  profiles: {},
  onBrowse: vi.fn(),
  onAppNameChange: vi.fn(),
  onAppPathChange: vi.fn(),
  onAppArgsChange: vi.fn(),
  onIconLoadError: vi.fn(),
  onAddCustomSlot: vi.fn(),
  onRemoveCustomSlot: vi.fn()
}

const GAMES_VALUE: GamesContextValue = {
  gamePaths: { ac: CONTENT_MANAGER },
  gameIcons: {},
  onBrowse: vi.fn(),
  onGamePathChange: vi.fn()
}

let container: HTMLDivElement
let root: Root | null = null

async function renderWith(runningApps: RunningApp[]): Promise<RowProbe> {
  rowProps.clear()
  getSettingsMock.mockResolvedValue({ gamePaths: { ac: CONTENT_MANAGER } })
  runningAppsMock.mockReturnValue({
    runningApps,
    runningStatus: { ac: runningApps.length > 0 },
    closableGameKeys: new Set<string>(),
    refreshRunningState: vi.fn().mockResolvedValue(undefined)
  })

  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(
      <NotifyProvider>
        <GamesContext.Provider value={GAMES_VALUE}>
          <AppsContext.Provider value={APPS_VALUE}>
            <GameList onNavigate={vi.fn()} />
          </AppsContext.Provider>
        </GamesContext.Provider>
      </NotifyProvider>
    )
  })

  const probe = rowProps.get('ac')
  expect(probe).toBeDefined()
  return probe as RowProbe
}

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
  vi.clearAllMocks()
})

describe('GameList splits the game from its companions by role', () => {
  test('a secondary named by image name is the game: no strip chip, the dot lights (#946)', async () => {
    const row = await renderWith([
      { path: 'acs.exe', name: 'acs.exe', gameKey: 'ac', role: 'game', tracked: true }
    ])

    expect(row.runningAppIcons).toEqual([])
    expect(row.isGameRunning).toBe(true)
  })

  test('a secondary stored as a full path is the game too (#932)', async () => {
    const row = await renderWith([
      {
        path: 'C:\\Games\\AC\\acs.exe',
        name: 'acs.exe',
        gameKey: 'ac',
        role: 'game',
        tracked: true
      }
    ])

    expect(row.runningAppIcons).toEqual([])
    expect(row.isGameRunning).toBe(true)
  })

  test('a running game whose path was repointed mid-session stays the game (#874)', async () => {
    // Launched from the old path, which no longer equals the configured one.
    const row = await renderWith([
      {
        path: 'C:\\Old\\Content Manager.exe',
        name: 'Content Manager.exe',
        gameKey: 'ac',
        role: 'game',
        tracked: false
      }
    ])

    expect(row.runningAppIcons).toEqual([])
    expect(row.isGameRunning).toBe(true)
  })

  test('a companion stays in the strip and does not light the dot (#587)', async () => {
    const row = await renderWith([
      { path: SIMHUB, name: 'SimHubWPF.exe', gameKey: 'ac', role: 'companion', tracked: false }
    ])

    expect(row.runningAppIcons.map((icon) => icon.path)).toEqual([SIMHUB])
    expect(row.isGameRunning).toBe(false)
  })

  test("the game's stuck warning still reaches the status dot (#737)", async () => {
    const row = await renderWith([
      {
        path: CONTENT_MANAGER,
        name: 'Content Manager.exe',
        gameKey: 'ac',
        role: 'game',
        tracked: false,
        warning: 'Content Manager.exe exited shortly after launch.'
      },
      { path: SIMHUB, name: 'SimHubWPF.exe', gameKey: 'ac', role: 'companion', tracked: false }
    ])

    expect(row.runningAppIcons.map((icon) => icon.path)).toEqual([SIMHUB])
    expect(row.gameStatusWarning).toBe('Content Manager.exe exited shortly after launch.')
    expect(row.gameStatusDismissPath).toBe(CONTENT_MANAGER)
  })
})
