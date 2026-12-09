/**
 * #875: a launch started from inside the open profile editor takes the same
 * launch lock as the row's own Launch button.
 *
 * With the editor open, the row's Launch is delegated to the editor so its
 * unsaved-changes confirm runs first, and the editor's launch reaches the lock
 * only through the `runLaunch` prop GameRow hands it. Drop that wiring and the
 * launch still goes out, just unlocked: every other row stays live during the
 * sequence and main's settle window, which is the #843 hazard and the #875
 * disagreement at once. The row-button tests cannot see this, because the
 * editor's path never touches the row's own `launchLock.run` call.
 *
 * Mounted with the real `useLaunchBlock`, and the lock is read for ANOTHER
 * game's row, which is what a regression would leave unblocked.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const launchProfileMock = vi.fn()

vi.mock('../../src/renderer/src/lib/electron', () => ({
  launchProfile: (...args: unknown[]) => launchProfileMock(...args),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  getProfileSwitchDiff: vi.fn(),
  switchProfileApps: vi.fn(),
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn()
}))

// Referentially stable across renders: the editor's settings-sync effect
// depends on these objects, and a fresh {} per render loops it (#923).
const APP_NAMES = {}
const UTILITY_ICONS = {}
const SETTINGS = {
  appPaths: { simhub: 'C:/Tools/SimHub.exe' },
  appNames: APP_NAMES,
  customSlots: 1,
  utilityIcons: UTILITY_ICONS
}

const PROFILE_SET = {
  activeProfileId: 'p1',
  profiles: [{ id: 'p1', name: 'Race Day', utilities: [{ id: 'simhub', enabled: true }] }]
}

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: vi.fn(async () => SETTINGS),
  getProfiles: vi.fn(async () => ({ ac: PROFILE_SET })),
  saveSettings: vi.fn(),
  saveProfile: vi.fn(),
  saveProfiles: vi.fn(),
  getMigrationFlags: vi.fn(),
  setMigrationFlags: vi.fn(),
  onStoreConfigChanged: vi.fn(),
  exportConfig: vi.fn(),
  previewImportConfig: vi.fn(),
  applyImportConfig: vi.fn(),
  cancelImportConfig: vi.fn()
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: vi.fn(), announce: vi.fn() }),
  NotifyProvider: ({ children }: { children: React.ReactNode }) => children
}))

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => SETTINGS
}))

vi.mock('../../src/renderer/src/hooks/useGameProfile', () => ({
  useGameProfile: () => ({
    profileSet: PROFILE_SET,
    profileState: { killControlsEnabled: true, relaunchControlsEnabled: true },
    loadProfileSet: vi.fn(async () => PROFILE_SET),
    getProfileRuntimeConfig: vi.fn(async () => PROFILE_SET),
    saveProfileSet: vi.fn(async () => undefined)
  })
}))

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

import { GameRow } from '../../src/renderer/src/components/game-list/GameRow'
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'
import { useLaunchBlock, type LaunchPhase } from '../../src/renderer/src/hooks/useLaunchBlock'
import type { Game } from '../../src/renderer/src/lib/config'

const GAME: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }
const SETTLE_MS = 10000

let container: HTMLDivElement
let root: Root | null = null
// What another game's row would render, read from the same lock.
let otherRow: { phase: LaunchPhase; isOwnGame: boolean } = { phase: 'idle', isOwnGame: false }

function Harness() {
  const { getRowLaunchState, launchLock } = useLaunchBlock()
  otherRow = getRowLaunchState('acc')
  return (
    <AppDirtyProvider>
      <GameRow
        game={GAME}
        isActive={true}
        isRunning={false}
        isGameRunning={false}
        runningAppIcons={[]}
        hasClosableApps={false}
        gamePathMissing={false}
        isDimmed={false}
        launchState={getRowLaunchState(GAME.key)}
        launchLock={launchLock}
        onRunningStateRefresh={vi.fn()}
        onToggleEditor={vi.fn()}
        onCloseEditor={vi.fn()}
        cacheInitialized={true}
      />
    </AppDirtyProvider>
  )
}

// The editor loads through awaited store reads and then sets state, so a few
// macrotask turns let it settle and register its launcher with the row.
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  otherRow = { phase: 'idle', isOwnGame: false }
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness />)
  })
  await settle()
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container.remove()
  vi.useRealTimers()
})

describe('a launch from the open profile editor takes the launch lock (#875)', () => {
  test("other rows are blocked while it runs and for main's settle window after it", async () => {
    let settleLaunch: ((reply: unknown) => void) | undefined
    launchProfileMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleLaunch = resolve
        })
    )

    // With the editor open, the row's Launch is the editor's launch.
    const launch = container.querySelector<HTMLButtonElement>('button.launcher-play-btn')
    expect(launch).not.toBeNull()
    await act(async () => {
      launch!.click()
    })

    expect(launchProfileMock).toHaveBeenCalledWith('ac')
    expect(otherRow).toMatchObject({ phase: 'launching', isOwnGame: false })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(async () => {
      settleLaunch?.({ success: true, launchedCount: 1, settleRemainingMs: SETTLE_MS })
    })
    expect(otherRow.phase).toBe('settling')

    await act(async () => {
      vi.advanceTimersByTime(SETTLE_MS)
    })
    expect(otherRow.phase).toBe('idle')
  })
})
