/**
 * #879, decided 2026-12-08: a profile switch asks only when it closes something,
 * names every app in its question and in its toast, closes only what the user
 * confirmed, and is saved once its close phase has run, whatever its starts do.
 *
 * Through the real GameRow and ConfirmDialog, with main's two switch calls
 * mocked: the plan (`getProfileSwitchDiff`) and the action
 * (`switchProfileApps`). Main's side of the same contract (what the plan
 * contains, and the refusal when more would close than was confirmed) is pinned
 * in ipcLaunch.test.ts.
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

const PROFILE_SET = {
  activeProfileId: 'monitor',
  profiles: [
    { id: 'monitor', name: 'Monitor' },
    { id: 'vr', name: 'VR' }
  ]
}

vi.mock('../../src/renderer/src/hooks/useGameProfile', () => ({
  useGameProfile: () => ({
    profileSet: PROFILE_SET,
    profileState: { killControlsEnabled: true, relaunchControlsEnabled: true },
    loadProfileSet: vi.fn().mockResolvedValue(PROFILE_SET),
    getProfileRuntimeConfig: vi.fn().mockResolvedValue(PROFILE_SET),
    saveProfileSet: vi.fn(),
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
import { switchPlan } from './switchPlanFixtures'
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'
import type { Game } from '../../src/renderer/src/lib/config'

const GAME: Game = { key: 'iracing', name: 'iRacing', icon: 'assets/iracing.png' }

let container: HTMLDivElement
let root: Root | null = null

const onRunningStateRefresh = vi.fn().mockResolvedValue(undefined)

async function renderRow({ isRunning = true, isGameRunning = true } = {}): Promise<void> {
  if (!root) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  const mounted = root
  await act(async () => {
    mounted.render(
      <AppDirtyProvider>
        <GameRow
          game={GAME}
          isActive={false}
          isRunning={isRunning}
          isGameRunning={isGameRunning}
          runningAppIcons={[]}
          hasClosableApps={false}
          isDimmed={false}
          launchState={IDLE_LAUNCH_STATE}
          launchLock={PASS_THROUGH_LAUNCH_LOCK}
          onRunningStateRefresh={onRunningStateRefresh}
          onToggleEditor={vi.fn()}
          onCloseEditor={vi.fn()}
          cacheInitialized={true}
        />
      </AppDirtyProvider>
    )
  })
}

const dialog = () => document.body.querySelector('[role="alertdialog"]')

function button(label: string): HTMLButtonElement {
  const found = Array.from(document.body.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.trim() === label
  )
  expect(found).toBeDefined()
  return found as HTMLButtonElement
}

async function pick(name: string): Promise<void> {
  const option = Array.from(document.body.querySelectorAll('button[role="menuitemradio"]')).find(
    (candidate) => candidate.textContent?.includes(name)
  ) as HTMLButtonElement | undefined
  expect(option).toBeDefined()
  await act(async () => {
    option!.click()
  })
}

async function click(label: string): Promise<void> {
  await act(async () => {
    button(label).click()
  })
}

beforeEach(() => {
  notifyMock.mockClear()
  switchProfileAppsMock.mockReset()
  getProfileSwitchDiffMock.mockReset()
  setActiveProfileMock.mockReset()
  setActiveProfileMock.mockResolvedValue({ success: true })
  switchProfileAppsMock.mockResolvedValue({ success: true, closePhaseRan: true })
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container.remove()
})

describe('a switch asks only when it closes something (#879, decision 1)', () => {
  test('control: nothing running, no plan and no question', async () => {
    await renderRow({ isRunning: false, isGameRunning: false })
    await pick('VR')

    expect(getProfileSwitchDiffMock).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
    expect(setActiveProfileMock).toHaveBeenCalledWith('vr')
    expect(notifyMock).toHaveBeenCalledWith('Switched to VR', 'success', 3000)
  })

  test('control: companions both profiles keep, so nothing to do and nothing to ask', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan())
    await renderRow()
    await pick('VR')

    expect(dialog()).toBeNull()
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).toHaveBeenCalledWith('vr')
  })

  test('a switch that only starts apps happens at once, and its toast names them', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ start: ['OpenKneeboard'] }))
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: [],
      started: ['OpenKneeboard']
    })
    await renderRow()
    await pick('VR')

    expect(dialog()).toBeNull()
    // Nothing was asked, so nothing is confirmed: main refuses the switch if
    // something to close turned up in between.
    expect(switchProfileAppsMock).toHaveBeenCalledWith('iracing', 'monitor', 'vr', [])
    expect(setActiveProfileMock).toHaveBeenCalledWith('vr')
    expect(notifyMock).toHaveBeenCalledTimes(1)
    expect(notifyMock.mock.calls[0].slice(0, 2)).toEqual([
      'Switched to VR. Started OpenKneeboard.',
      'success'
    ])
  })

  test('an app waiting for permission that the switch drops counts, so it asks', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ cancelPrompts: ['SimHub'] }))
    await renderRow()
    await pick('VR')

    expect(dialog()?.textContent).toContain(
      'SimHub is waiting for administrator permission and will not start.'
    )
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
  })
})

describe('the question names every app (#879, decision 3)', () => {
  test('it names what it closes and starts, and the game, with focus on Keep Current', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(
      switchPlan({ close: ['SimHub', 'Crew Chief'], start: ['OpenKneeboard'] })
    )
    await renderRow()
    await pick('VR')

    expect(dialog()?.querySelector('h2')?.textContent).toBe('Switch to "VR"?')
    expect(dialog()?.querySelector('p')?.textContent).toBe(
      'This closes SimHub and Crew Chief and starts OpenKneeboard. iRacing keeps running.'
    )
    // Destructive, and Enter lands on the button that closes nothing.
    expect(button('Switch Profile').className).toContain('danger-action')
    expect(document.activeElement).toBe(button('Keep Current'))
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
  })

  test('the game is not named when it is not running', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
    await renderRow({ isGameRunning: false })
    await pick('VR')

    expect(dialog()?.querySelector('p')?.textContent).toBe('This closes SimHub.')
  })

  test('an app whose close Windows already refused keeps the hedge', async () => {
    getProfileSwitchDiffMock.mockResolvedValue({
      ...switchPlan(),
      close: [{ id: 'id:SimHub', name: 'SimHub', elevated: true }]
    })
    await renderRow({ isGameRunning: false })
    await pick('VR')

    expect(dialog()?.querySelector('p')?.textContent).toBe(
      'This closes SimHub. If SimHub is running as administrator, close it manually or run SimLauncher as administrator.'
    )
  })

  test('Keep Current switches nothing', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
    await renderRow()
    await pick('VR')
    await click('Keep Current')

    expect(dialog()).toBeNull()
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
  })
})

describe('the switch acts on what was confirmed (#879, decisions 4 to 6)', () => {
  test('Switch Profile sends the apps the question named, and the toast names what happened', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(
      switchPlan({
        close: ['SimHub'],
        cancelPrompts: ['Crew Chief'],
        start: ['OpenKneeboard', 'Garage 61']
      })
    )
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['SimHub'],
      started: ['OpenKneeboard', 'Garage 61']
    })
    await renderRow()
    await pick('VR')
    await click('Switch Profile')

    expect(switchProfileAppsMock).toHaveBeenCalledWith('iracing', 'monitor', 'vr', [
      'id:SimHub',
      'id:Crew Chief'
    ])
    // The plan is not asked again: main re-plans and checks against these ids.
    expect(getProfileSwitchDiffMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).toHaveBeenCalledWith('vr')
    expect(notifyMock).toHaveBeenCalledTimes(1)
    const [message, type, durationMs] = notifyMock.mock.calls[0]
    expect([message, type]).toEqual([
      'Switched to VR. Closed SimHub. Started OpenKneeboard and Garage 61.',
      'success'
    ])
    // Longer than a bare "Switched to VR", which there is less of to read.
    expect(durationMs).toBeGreaterThan(3000)
  })

  test('more to close than was confirmed: nothing saved, said once, not asked again', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
    switchProfileAppsMock.mockResolvedValue({
      success: false,
      changed: true,
      error: 'Something changed. Pick the profile again.'
    })
    await renderRow()
    await pick('VR')
    await click('Switch Profile')

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
    expect(notifyMock).toHaveBeenCalledWith('Something changed. Pick the profile again.', 'warn')
  })

  test('a start that failed after the close phase still saves the switch, and says so', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(
      switchPlan({ close: ['SimHub'], start: ['Crew Chief', 'OpenKneeboard'] })
    )
    switchProfileAppsMock.mockResolvedValue({
      success: false,
      closePhaseRan: true,
      error: 'Failed to launch OpenKneeboard.exe: Windows denied permission to run it.',
      closed: ['SimHub'],
      started: ['Crew Chief'],
      failedToStart: [{ name: 'OpenKneeboard', error: 'Windows denied permission to run it.' }]
    })
    await renderRow()
    await pick('VR')
    await click('Switch Profile')

    expect(setActiveProfileMock).toHaveBeenCalledWith('vr')
    expect(notifyMock).toHaveBeenCalledTimes(1)
    expect(notifyMock.mock.calls[0].slice(0, 2)).toEqual([
      'Switched to VR. Closed SimHub. Started Crew Chief. OpenKneeboard failed to start: Windows denied permission to run it.',
      'error'
    ])
  })

  test('control: a switch refused before its close phase is still not saved', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
    switchProfileAppsMock.mockResolvedValue({
      success: false,
      error: 'Another profile is already launching.'
    })
    await renderRow()
    await pick('VR')
    await click('Switch Profile')

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(notifyMock).toHaveBeenCalledWith('Another profile is already launching.', 'error')
  })

  test('an app the switch could not close comes after what it did', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub', 'Crew Chief'] }))
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['Crew Chief'],
      killFailures: [{ appName: 'SimHub', appPath: 'C:/Tools/SimHub.exe', reason: 'still_running' }]
    })
    await renderRow()
    await pick('VR')
    await click('Switch Profile')

    expect(notifyMock.mock.calls[0].slice(0, 2)).toEqual([
      'Switched to VR. Closed Crew Chief. SimHub could not be closed and is still running.',
      'warn'
    ])
  })
})

// Break-it review of #879.
describe('what the plan could not see', () => {
  // A prompt answered while main read the process list leaves an app the plan
  // saw neither running nor waiting. The row then asks main rather than saving
  // bare, and main, seeing the app, refuses with "Something changed".
  test('a plan flagged as unsettled goes to main instead of the bare save', async () => {
    getProfileSwitchDiffMock.mockResolvedValue({ ...switchPlan(), promptSettledDuringScan: true })
    await renderRow()
    await pick('VR')

    expect(dialog()).toBeNull()
    expect(switchProfileAppsMock).toHaveBeenCalledWith('iracing', 'monitor', 'vr', [])
  })

  // Everything the question named stopped while it was open, so the switch it
  // confirmed is not the one that would happen. Said once, nothing saved.
  test('a row that stopped running while the question was open does not save bare', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
    await renderRow()
    await pick('VR')
    await renderRow({ isRunning: false, isGameRunning: false })
    await click('Switch Profile')

    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(notifyMock).toHaveBeenCalledWith('Something changed. Pick the profile again.', 'warn')
  })
})
