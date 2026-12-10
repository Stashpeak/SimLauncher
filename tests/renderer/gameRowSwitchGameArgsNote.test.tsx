/**
 * #861: switching profiles while the game runs never restarts it, so when the
 * incoming profile would give the game different launch arguments, the switch
 * toast says when they apply.
 *
 * Asserted at the notification layer, through the real GameRow (harness from
 * gameRowStrandedConsentPrompt.test.tsx). Three things only the row can get
 * wrong: the note rides on the switch's ONE toast rather than a second one
 * (two would write the same live region and a screen reader reads only the
 * last); it is gated on the GAME running, not on any companion; and it joins a
 * warned switch instead of replacing the warning.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const notifyMock = vi.fn()
const switchProfileAppsMock = vi.fn()
const getProfileSwitchDiffMock = vi.fn()
const setActiveProfileMock = vi.fn()

vi.mock('../../src/renderer/src/lib/electron', () => ({
  launchProfile: vi.fn(),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  getProfileSwitchDiff: (...args: unknown[]) => getProfileSwitchDiffMock(...args),
  switchProfileApps: (...args: unknown[]) => switchProfileAppsMock(...args)
}))

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: vi.fn(),
  saveSettings: vi.fn(),
  getProfiles: vi.fn(),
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
  useNotify: () => ({ notify: notifyMock, announce: vi.fn() }),
  NotifyProvider: ({ children }: { children: React.ReactNode }) => children
}))

// Monitor has no game arguments, VR has the requester's flag.
const PROFILE_SET = {
  activeProfileId: 'monitor',
  profiles: [
    { id: 'monitor', name: 'Monitor' },
    { id: 'vr', name: 'VR', gameArgs: '+XR' }
  ]
}

vi.mock('../../src/renderer/src/hooks/useGameProfile', () => ({
  useGameProfile: () => ({
    profileSet: PROFILE_SET,
    profileState: { killControlsEnabled: true, relaunchControlsEnabled: true },
    loadProfileSet: vi.fn().mockResolvedValue(PROFILE_SET),
    getProfileRuntimeConfig: vi.fn().mockResolvedValue(PROFILE_SET),
    saveProfileSet: vi.fn(),
    // The switch commits through this (#843).
    setActiveProfile: setActiveProfileMock
  })
}))

vi.mock('../../src/renderer/src/hooks/useProfileMenu', () => ({
  useProfileMenu: () => ({
    profileMenuOpen: true,
    setProfileMenuOpen: vi.fn(),
    openProfileMenu: vi.fn(),
    closeProfileMenu: vi.fn(),
    newProfileFormOpen: false,
    setNewProfileFormOpen: vi.fn(),
    newProfileName: '',
    setNewProfileName: vi.fn(),
    profileMenuRef: { current: null },
    menuRef: { current: null },
    triggerRef: { current: null },
    handleProfileMenuTriggerKeyDown: vi.fn(),
    handleProfileMenuKeyDown: vi.fn(),
    newProfileInputRef: { current: null }
  })
}))

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

import { GameRow } from '../../src/renderer/src/components/game-list/GameRow'
import { IDLE_LAUNCH_STATE, PASS_THROUGH_LAUNCH_LOCK } from './launchLockFixtures'
import { CLOSING_PLAN } from './switchPlanFixtures'
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'
import type { Game } from '../../src/renderer/src/lib/config'

const GAME: Game = { key: 'lmu', name: 'Le Mans Ultimate', icon: 'assets/lmu.png' }
const NOTE = 'New game arguments apply the next time Le Mans Ultimate launches.'

let container: HTMLDivElement
let root: Root | null = null

// `isRunning` is true either way (a companion is up), so the switch takes the
// running-row path; only `isGameRunning` varies.
async function renderRow(isGameRunning: boolean): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(
      <AppDirtyProvider>
        <GameRow
          game={GAME}
          isActive={false}
          isRunning={true}
          isGameRunning={isGameRunning}
          runningAppIcons={[
            { appPath: 'C:/Tools/SimHub.exe', icon: 'assets/simhub.png', name: 'SimHub' }
          ]}
          hasClosableApps={true}
          isDimmed={false}
          launchState={IDLE_LAUNCH_STATE}
          launchLock={PASS_THROUGH_LAUNCH_LOCK}
          onRunningStateRefresh={vi.fn().mockResolvedValue(undefined)}
          onToggleEditor={vi.fn()}
          onCloseEditor={vi.fn()}
          cacheInitialized={true}
        />
      </AppDirtyProvider>
    )
  })
}

async function switchToProfile(name: string): Promise<void> {
  const option = Array.from(document.body.querySelectorAll('button[role="menuitemradio"]')).find(
    (button) => button.textContent?.includes(name)
  ) as HTMLButtonElement | undefined
  expect(option).toBeDefined()
  await act(async () => {
    option!.click()
  })

  const confirm = Array.from(document.body.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === 'Switch Profile'
  ) as HTMLButtonElement | undefined
  expect(confirm).toBeDefined()
  await act(async () => {
    confirm!.click()
  })
}

beforeEach(() => {
  notifyMock.mockClear()
  switchProfileAppsMock.mockReset()
  setActiveProfileMock.mockReset()
  setActiveProfileMock.mockResolvedValue({ success: true })
  getProfileSwitchDiffMock.mockReset()
  getProfileSwitchDiffMock.mockResolvedValue(CLOSING_PLAN)
  switchProfileAppsMock.mockResolvedValue({ success: true, launchedCount: 1, skippedCount: 0 })
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
})

describe('the switch toast names when the new game arguments apply (#861)', () => {
  test('one toast, the confirmation plus the note, held long enough to read', async () => {
    await renderRow(true)
    await switchToProfile('VR')

    expect(setActiveProfileMock).toHaveBeenCalledTimes(1)
    expect(notifyMock).toHaveBeenCalledTimes(1)
    const [message, type, durationMs] = notifyMock.mock.calls[0]
    expect([message, type]).toEqual([`Switched to VR. ${NOTE}`, 'success'])
    // Longer than a plain success toast, because there is more to read (#879).
    expect(durationMs).toBeGreaterThanOrEqual(5000)
  })

  test('no note when only a companion is running, not the game', async () => {
    await renderRow(false)
    await switchToProfile('VR')

    expect(notifyMock).toHaveBeenCalledTimes(1)
    expect(notifyMock).toHaveBeenCalledWith('Switched to VR', 'success', 3000)
  })

  test('a warned switch keeps its warning and gains the note', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      launchedCount: 1,
      skippedCount: 0,
      warning: 'SimHub took longer than usual to start.'
    })

    await renderRow(true)
    await switchToProfile('VR')

    expect(notifyMock).toHaveBeenCalledTimes(1)
    // Since #879 the toast says where it switched to first, and the warning
    // follows it instead of replacing it.
    const [message, type, durationMs] = notifyMock.mock.calls[0]
    expect([message, type]).toEqual([
      `Switched to VR. SimHub took longer than usual to start. ${NOTE}`,
      'warn'
    ])
    // At least a warning's usual time, longer for this much text (#879).
    expect(durationMs).toBeGreaterThanOrEqual(5000)
  })
})
