/**
 * #1093: the profile editor's empty apps list opens Settings at Utility Apps.
 * The editor lives inside a row, and only GameList holds the App's navigation,
 * so this checks the hand-off a row gets: Settings, with the apps section as
 * the target, through the same deep link as the "Configure Games" button
 * (#583, #642), whose App handler asks about unsaved changes first.
 *
 * GameRow is a probe that records its props.
 */
import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: vi.fn().mockResolvedValue({ gamePaths: { ac: 'C:\\Games\\AC\\acs.exe' } }),
  getMissingGamePaths: vi.fn().mockResolvedValue([]),
  onStoreConfigChanged: () => () => {}
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  getFileIcon: vi.fn().mockResolvedValue(null),
  onAppLaunchError: () => () => {},
  onProcessNameMismatchWarning: () => () => {},
  onStrandedConsentPrompts: () => () => {}
}))

vi.mock('../../src/renderer/src/hooks/useRunningApps', () => ({
  useRunningApps: () => ({
    runningApps: [],
    runningStatus: {},
    closableGameKeys: new Set<string>(),
    refreshRunningState: vi.fn().mockResolvedValue(undefined)
  })
}))

vi.mock('../../src/renderer/src/hooks/useLaunchBlock', () => ({
  useLaunchBlock: () => ({
    getRowLaunchState: () => ({ phase: 'idle', isOwnGame: false, settleUntil: null }),
    launchLock: { run: vi.fn(), read: vi.fn() }
  })
}))

const rows = vi.hoisted(() => new Map<string, { onOpenAppsSettings?: () => void }>())
vi.mock('../../src/renderer/src/components/game-list/GameRow', () => ({
  GameRow: (props: { game: { key: string }; onOpenAppsSettings?: () => void }) => {
    rows.set(props.game.key, props)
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

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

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
  gamePaths: { ac: 'C:\\Games\\AC\\acs.exe' },
  gameIcons: {},
  onBrowse: vi.fn(),
  onGamePathChange: vi.fn()
}

let container: HTMLDivElement
let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
  rows.clear()
})

test('a row hands its editor the way to Settings at Utility Apps (#1093)', async () => {
  const onNavigate = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(
      <NotifyProvider>
        <GamesContext.Provider value={GAMES_VALUE}>
          <AppsContext.Provider value={APPS_VALUE}>
            <GameList onNavigate={onNavigate} />
          </AppsContext.Provider>
        </GamesContext.Provider>
      </NotifyProvider>
    )
  })

  const row = rows.get('ac')
  expect(row?.onOpenAppsSettings).toBeTypeOf('function')
  act(() => row?.onOpenAppsSettings?.())

  expect(onNavigate).toHaveBeenCalledTimes(1)
  expect(onNavigate).toHaveBeenCalledWith('settings', 'apps')
})
