/**
 * #924: a profile switch from the row's menu used to replace the open editor's
 * profile without a word, and its unsaved edits went with it. The switch now
 * asks first: Save & Switch, Discard & Switch, or Cancel. Creating a profile
 * from the menu makes the new one active, so it asks too.
 *
 * Mounts the real `GameRow` with the real `ProfileEditor` inside
 * `AppDirtyProvider`, so the edit, the dialog and the dirty state the save bar
 * reads are the app's own. The store and the IPC calls are mocked.
 *
 * The order matters as much as the dialog (#875 decision 9, #879): the launch
 * refusal comes before the question, and Discard drops nothing until the
 * switch commits, so a Keep Current at the running switch's confirmation
 * leaves the edit where it was.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, useReducer } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const notifyMock = vi.fn()

const getProfileSwitchDiffMock = vi.fn(async () => switchPlan({ close: ['SimHub'] }))
const switchProfileAppsMock = vi.fn(async () => ({ success: true }))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  launchProfile: vi.fn(),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  getProfileSwitchDiff: (...args: unknown[]) => getProfileSwitchDiffMock(...(args as [])),
  switchProfileApps: (...args: unknown[]) => switchProfileAppsMock(...(args as [])),
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn()
}))

const APP_PATHS = { simhub: 'C:/Tools/SimHub.exe' }
// Referentially stable across renders: the editor's settings-sync effect
// depends on these objects, and a fresh {} per render loops it forever (#923).
const APP_NAMES = {}
const UTILITY_ICONS = {}
const SETTINGS = {
  appPaths: APP_PATHS,
  appNames: APP_NAMES,
  customSlots: 1,
  utilityIcons: UTILITY_ICONS
}

const RACE_DAY = {
  id: 'p1',
  name: 'Race Day',
  utilities: [{ id: 'simhub', enabled: true }],
  launchAutomatically: true
}
const ENDURANCE = {
  id: 'p2',
  name: 'Endurance',
  utilities: [{ id: 'simhub', enabled: false }],
  launchAutomatically: true
}

type ProfileSetFixture = { activeProfileId: string; profiles: Array<Record<string, unknown>> }
let currentSet: ProfileSetFixture = { activeProfileId: 'p1', profiles: [RACE_DAY, ENDURANCE] }
let rerenderRow: (() => void) | undefined

const saveProfileSetMock = vi.fn(async (next: ProfileSetFixture) => {
  currentSet = next
  rerenderRow?.()
  return { success: true }
})
const setActiveProfileMock = vi.fn(async (activeProfileId: string) => {
  currentSet = { ...currentSet, activeProfileId }
  rerenderRow?.()
  return { success: true, profileSet: currentSet }
})
// The editor's own save (`persistProfile`) writes through the store module.
const saveProfileMock = vi.fn(async (_gameKey: string, next: ProfileSetFixture) => {
  currentSet = next
  return { success: true }
})

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: vi.fn(async () => SETTINGS),
  getProfiles: vi.fn(async () => ({ ac: currentSet })),
  saveSettings: vi.fn(),
  saveProfile: (...args: unknown[]) => saveProfileMock(...(args as [string, ProfileSetFixture])),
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

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => SETTINGS
}))

vi.mock('../../src/renderer/src/hooks/useGameProfile', () => ({
  useGameProfile: () => ({
    profileSet: currentSet,
    profileState: { killControlsEnabled: true, relaunchControlsEnabled: true },
    loadProfileSet: vi.fn(async () => currentSet),
    getProfileRuntimeConfig: vi.fn(async () => currentSet),
    saveProfileSet: saveProfileSetMock,
    setActiveProfile: setActiveProfileMock
  })
}))

// Open, with the new-profile form as each test sets it, so the menu's items and
// its form are in the DOM and both paths run through the row's own handlers.
let menuState = { newProfileFormOpen: false, newProfileName: '' }
const closeProfileMenuMock = vi.fn()
vi.mock('../../src/renderer/src/hooks/useProfileMenu', () => ({
  useProfileMenu: () => ({
    profileMenuOpen: true,
    setProfileMenuOpen: vi.fn(),
    openProfileMenu: vi.fn(),
    closeProfileMenu: closeProfileMenuMock,
    newProfileFormOpen: menuState.newProfileFormOpen,
    setNewProfileName: vi.fn(),
    setNewProfileFormOpen: vi.fn(),
    newProfileName: menuState.newProfileName,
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
import { AppDirtyProvider, useAppDirty } from '../../src/renderer/src/contexts/AppDirtyContext'
import type { LaunchLockHandle } from '../../src/renderer/src/hooks/useLaunchBlock'
import type { Game } from '../../src/renderer/src/lib/config'

const GAME: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }

// The settle window after a launch of this game, eight seconds from now.
const SETTLING_LOCK: LaunchLockHandle = {
  run: (_gameKey, launch) => launch(),
  read: () => ({ phase: 'settling', gameKey: 'ac', settleUntil: Date.now() + 8000, runId: 1 })
}

let container: HTMLDivElement
let root: Root | null = null
let dirtyScope: string | null = null
let requestDiscardAll: ((intent?: 'revert' | 'leave') => Promise<void>) | null = null
let requestSaveAll: (() => Promise<boolean>) | null = null
const closeEditorMock = vi.fn()
const refreshRunningStateMock = vi.fn(async () => {})

function DirtyProbe() {
  const dirty = useAppDirty()
  dirtyScope = dirty.activeProfileEditorScope
  requestDiscardAll = dirty.requestDiscardAll
  requestSaveAll = dirty.requestSaveAll
  return null
}

function Harness({ isRunning, launchLock }: { isRunning: boolean; launchLock: LaunchLockHandle }) {
  const [, forceRender] = useReducer((count: number) => count + 1, 0)
  rerenderRow = forceRender
  return (
    <AppDirtyProvider>
      <DirtyProbe />
      <GameRow
        game={GAME}
        isActive={true}
        isRunning={isRunning}
        isGameRunning={isRunning}
        runningAppIcons={[]}
        hasClosableApps={false}
        gamePathMissing={false}
        isDimmed={false}
        launchState={IDLE_LAUNCH_STATE}
        launchLock={launchLock}
        onRunningStateRefresh={refreshRunningStateMock}
        onToggleEditor={vi.fn()}
        onCloseEditor={closeEditorMock}
        cacheInitialized={true}
      />
    </AppDirtyProvider>
  )
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mountRow({
  isRunning = false,
  launchLock = PASS_THROUGH_LAUNCH_LOCK
}: { isRunning?: boolean; launchLock?: LaunchLockHandle } = {}): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness isRunning={isRunning} launchLock={launchLock} />)
  })
  await settle()
}

function launchWithProfileToggle(): HTMLElement {
  const toggle = container.querySelector<HTMLElement>(
    '[role="switch"][aria-label="Launch game with profile"]'
  )
  expect(toggle).not.toBeNull()
  return toggle!
}

// The edit every test makes: Race Day launches the game, and this turns it off.
async function editProfile(): Promise<void> {
  await act(async () => {
    launchWithProfileToggle().click()
  })
  await settle()
  expect(dirtyScope).toBe('ac:p1')
}

async function clickProfile(name: string): Promise<void> {
  // The menu is portalled out of the row (#884), so it is outside `container`.
  const option = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')
  ).find((button) => button.textContent?.includes(name))
  expect(option).toBeDefined()
  await act(async () => {
    option!.click()
  })
  await settle()
}

function dialog(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="alertdialog"]')
}

async function answer(label: string): Promise<void> {
  const button = Array.from(dialog()?.querySelectorAll('button') ?? []).find(
    (candidate) => candidate.textContent?.trim() === label
  )
  expect(button, `a "${label}" button in ${dialog()?.textContent ?? 'no dialog'}`).toBeDefined()
  await act(async () => {
    button!.click()
  })
  await settle()
}

beforeEach(() => {
  vi.clearAllMocks()
  currentSet = { activeProfileId: 'p1', profiles: [RACE_DAY, ENDURANCE] }
  menuState = { newProfileFormOpen: false, newProfileName: '' }
  dirtyScope = null
  getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
  refreshRunningStateMock.mockResolvedValue(undefined)
  switchProfileAppsMock.mockResolvedValue({ success: true })
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  rerenderRow = undefined
  container.remove()
})

describe('a profile switch with unsaved edits in the editor asks first (#924)', () => {
  test('the switch asks Save, Discard or Cancel before anything moves', async () => {
    await mountRow()
    await editProfile()

    await clickProfile('Endurance')

    expect(dialog()?.textContent).toContain(
      'You have unsaved changes in this profile. Save them before switching to "Endurance"?'
    )
    const labels = Array.from(dialog()!.querySelectorAll('button')).map((button) =>
      button.textContent?.trim()
    )
    expect(labels).toEqual(['Save & Switch', 'Discard & Switch', 'Cancel'])
    // The menu closes before the dialog opens, without its own focus hand-back
    // (Codex P1 on #884).
    expect(closeProfileMenuMock).toHaveBeenCalledWith(false)
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(saveProfileMock).not.toHaveBeenCalled()
  })

  test('Cancel leaves the editor on its profile with the edit intact', async () => {
    await mountRow()
    await editProfile()
    await clickProfile('Endurance')

    await answer('Cancel')

    expect(dialog()).toBeNull()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(saveProfileMock).not.toHaveBeenCalled()
    expect(currentSet.activeProfileId).toBe('p1')
    expect(dirtyScope).toBe('ac:p1')
    expect(launchWithProfileToggle().getAttribute('aria-checked')).toBe('false')
  })

  test('Discard switches and the edit is gone, unsaved', async () => {
    await mountRow()
    await editProfile()
    await clickProfile('Endurance')

    await answer('Discard & Switch')

    expect(setActiveProfileMock).toHaveBeenCalledWith('p2')
    expect(saveProfileMock).not.toHaveBeenCalled()
    expect(currentSet.profiles.find((profile) => profile.id === 'p1')).toEqual(RACE_DAY)
    expect(dirtyScope).toBeNull()
    expect(notifyMock).toHaveBeenCalledWith('Switched to Endurance', 'success', 3000)
  })

  test('Save writes the edit to the profile being left, then switches', async () => {
    await mountRow()
    await editProfile()
    await clickProfile('Endurance')

    await answer('Save & Switch')

    expect(saveProfileMock).toHaveBeenCalledTimes(1)
    const saved = currentSet.profiles.find((profile) => profile.id === 'p1')
    expect(saved?.launchAutomatically).toBe(false)
    expect(saveProfileMock.mock.invocationCallOrder[0]).toBeLessThan(
      setActiveProfileMock.mock.invocationCallOrder[0]
    )
    expect(setActiveProfileMock).toHaveBeenCalledWith('p2')
    expect(dirtyScope).toBeNull()
  })

  test('a refused save stops the switch and keeps the edit on screen', async () => {
    saveProfileMock.mockResolvedValueOnce({
      success: false,
      error: 'Assetto Corsa is still launching.'
    } as never)
    await mountRow()
    await editProfile()
    await clickProfile('Endurance')

    await answer('Save & Switch')

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(dirtyScope).toBe('ac:p1')
    expect(launchWithProfileToggle().getAttribute('aria-checked')).toBe('false')
  })

  test('with no edits the switch happens at once, with no dialog', async () => {
    await mountRow()

    await clickProfile('Endurance')

    expect(dialog()).toBeNull()
    expect(setActiveProfileMock).toHaveBeenCalledWith('p2')
  })
})

describe('a running switch: the edits question, then the switch confirmation (#924, #879)', () => {
  test('Discard, then Keep Current: nothing moves and the edit survives', async () => {
    await mountRow({ isRunning: true })
    await editProfile()
    await clickProfile('Endurance')

    await answer('Discard & Switch')
    // The running switch's own confirmation, which names what it closes (#879).
    expect(dialog()?.textContent).toContain('Switch to "Endurance"?')
    expect(dialog()?.textContent).toContain('This closes SimHub.')
    await answer('Keep Current')

    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(dirtyScope).toBe('ac:p1')
    expect(launchWithProfileToggle().getAttribute('aria-checked')).toBe('false')
  })

  test('Save, then Keep Current: the edit is saved and nothing switches', async () => {
    await mountRow({ isRunning: true })
    await editProfile()
    await clickProfile('Endurance')

    await answer('Save & Switch')
    await answer('Keep Current')

    expect(saveProfileMock).toHaveBeenCalledTimes(1)
    expect(currentSet.profiles.find((profile) => profile.id === 'p1')?.launchAutomatically).toBe(
      false
    )
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(currentSet.activeProfileId).toBe('p1')
  })

  test('Discard, then Switch Profile: the switch runs once and is not asked again', async () => {
    await mountRow({ isRunning: true })
    await editProfile()
    await clickProfile('Endurance')

    await answer('Discard & Switch')
    await answer('Switch Profile')

    expect(dialog()).toBeNull()
    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).toHaveBeenCalledWith('p2')
    expect(saveProfileMock).not.toHaveBeenCalled()
    expect(dirtyScope).toBeNull()
  })
})

describe('while the switch runs, the editor is read-only and does not close (#924)', () => {
  // The commit remounts the editor, so an edit typed or a close dialog opened
  // while `switchProfileApps` runs would go with it, unasked.
  test('the editor is inert, and the gear and Escape do nothing, until the commit', async () => {
    let finish: (reply: { success: boolean }) => void = () => {}
    switchProfileAppsMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    await mountRow({ isRunning: true })
    await editProfile()
    await clickProfile('Endurance')
    await answer('Discard & Switch')
    await answer('Switch Profile')
    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)

    const editorWrapper = container.querySelector('#profile-editor-ac .pb-4')
    expect(editorWrapper?.hasAttribute('inert')).toBe(true)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Close profile settings for Assetto Corsa"]'
        )!
        .click()
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    await settle()
    expect(dialog()).toBeNull()
    expect(closeEditorMock).not.toHaveBeenCalled()

    await act(async () => finish({ success: true }))
    await settle()

    expect(setActiveProfileMock).toHaveBeenCalledWith('p2')
    expect(container.querySelector('#profile-editor-ac .pb-4')?.hasAttribute('inert')).toBe(false)
    expect(dirtyScope).toBeNull()
  })
})

describe('nothing else ends or undoes a switch while it runs (bots on #1136)', () => {
  function holdSwitch(): () => Promise<void> {
    let finish: (reply: { success: boolean }) => void = () => {}
    switchProfileAppsMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    return async () => {
      await act(async () => finish({ success: true }))
      await settle()
    }
  }

  // CodeRabbit: a second pick ended the first switch's lock in its finally.
  test('a second pick while a switch runs is turned away and leaves the lock on', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan())
    let finishRefresh: () => void = () => {}
    refreshRunningStateMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishRefresh = resolve))
    )
    await mountRow({ isRunning: true })
    await editProfile()
    await clickProfile('Endurance')
    await answer('Discard & Switch')
    expect(refreshRunningStateMock).toHaveBeenCalledTimes(1)

    await clickProfile('Endurance')

    expect(dialog()).toBeNull()
    expect(container.querySelector('#profile-editor-ac .pb-4')?.hasAttribute('inert')).toBe(true)
    await act(async () => finishRefresh())
    await settle()
    expect(setActiveProfileMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).toHaveBeenCalledWith('p2')
  })

  // CodeRabbit: a Save from the bar writes the profile being left as active.
  test('a Save from the bar while the switch runs writes nothing', async () => {
    const finish = holdSwitch()
    await mountRow({ isRunning: true })
    await editProfile()
    await clickProfile('Endurance')
    await answer('Discard & Switch')
    await answer('Switch Profile')

    await act(async () => {
      await requestSaveAll?.()
    })
    await finish()

    expect(saveProfileMock).not.toHaveBeenCalled()
    expect(currentSet.activeProfileId).toBe('p2')
  })

  // CodeRabbit and Codex: an app-level discard remounts the list, and the
  // row's unmount used to remove the "+" profile while the switch still ran.
  test('a row unmounted mid-switch leaves the "+" profile to the switch', async () => {
    const finish = holdSwitch()
    await mountRow({ isRunning: true })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="New profile"]')!.click()
    })
    await settle()
    await clickProfile('Endurance')
    await answer('Switch Profile')

    await act(async () => {
      root?.unmount()
    })
    root = null
    await finish()

    expect(currentSet.activeProfileId).toBe('p2')
    expect(currentSet.profiles.map((profile) => profile.name)).toEqual([
      'Race Day',
      'Endurance',
      'New Profile'
    ])
  })
})

describe('a "+" profile switched away from is kept, even if the app discards mid-switch (#924, #980)', () => {
  // Settings or window close during the switch answers Discard through the
  // app's discard pipeline, not through the editor's close.
  test('a discard while the switch runs removes nothing, and the switch keeps the profile', async () => {
    let finish: (reply: { success: boolean }) => void = () => {}
    switchProfileAppsMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    await mountRow({ isRunning: true })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="New profile"]')!.click()
    })
    await settle()
    expect(currentSet.profiles.map((profile) => profile.name)).toContain('New Profile')

    await clickProfile('Endurance')
    await answer('Switch Profile')
    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      await requestDiscardAll?.('leave')
    })
    await act(async () => finish({ success: true }))
    await settle()

    expect(currentSet.activeProfileId).toBe('p2')
    expect(currentSet.profiles.map((profile) => profile.name)).toEqual([
      'Race Day',
      'Endurance',
      'New Profile'
    ])
  })
})

describe('the launch refusal comes before the edits question (#875 decision 9)', () => {
  test('a refused switch never asks, and the edit survives', async () => {
    await mountRow({ launchLock: SETTLING_LOCK })
    await editProfile()

    await clickProfile('Endurance')

    expect(dialog()).toBeNull()
    expect(notifyMock).toHaveBeenCalledWith(expect.stringMatching(/settl/i), 'warn')
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(dirtyScope).toBe('ac:p1')
    expect(launchWithProfileToggle().getAttribute('aria-checked')).toBe('false')
  })
})

describe('creating a profile from the row menu asks too (#924)', () => {
  async function submitNewProfile(): Promise<void> {
    const form = document.body
      .querySelector<HTMLInputElement>('input[aria-label="New profile name"]')
      ?.closest('form')
    expect(form).toBeTruthy()
    await act(async () => {
      form!.requestSubmit()
    })
    await settle()
  }

  test('Cancel creates nothing and keeps the edit', async () => {
    menuState = { newProfileFormOpen: true, newProfileName: 'Wet' }
    await mountRow()
    await editProfile()

    await submitNewProfile()
    expect(dialog()?.textContent).toContain('Save or discard them before creating a new profile?')
    await answer('Cancel')

    expect(saveProfileSetMock).not.toHaveBeenCalled()
    expect(currentSet.profiles).toHaveLength(2)
    expect(dirtyScope).toBe('ac:p1')
  })

  test('Discard creates the profile and the edit is gone, unsaved', async () => {
    menuState = { newProfileFormOpen: true, newProfileName: 'Wet' }
    await mountRow()
    await editProfile()

    await submitNewProfile()
    await answer('Discard & Create New')

    expect(saveProfileMock).not.toHaveBeenCalled()
    expect(currentSet.profiles.map((profile) => profile.name)).toEqual([
      'Race Day',
      'Endurance',
      'Wet'
    ])
    expect(dirtyScope).toBeNull()
  })
})
