/**
 * #923: guards the `key` on `<ProfileEditor>` in `GameRow` that fixed #880.
 *
 * `useDirtyTracking` captures its baseline once and only `resetDirty` clears
 * it. Without a key that changes with the active profile, React reuses the
 * editor instance across a profile switch, the reload effect fills it with the
 * new profile's values, and they are compared against the OLD profile's
 * baseline: the editor reports changes nobody made. The mechanism is pinned in
 * `profileEditorRemountOnSwitch.test.tsx`; this file mounts the real `GameRow`,
 * so deleting the key turns it red. That was checked by deleting it.
 *
 * The liveness half matters as much: a row that never reported dirty at all
 * would pass the first test, so an edit to the same profile must still be seen.
 *
 * Dirty is read from `AppDirtyContext`, the signal the save bar and the
 * Unsaved changes dialog use.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, useReducer } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const notifyMock = vi.fn()

vi.mock('../../src/renderer/src/lib/electron', () => ({
  launchProfile: vi.fn(),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  getProfileSwitchDiff: vi.fn(),
  switchProfileApps: vi.fn(),
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn()
}))

const APP_PATHS = { simhub: 'C:/Tools/SimHub.exe' }
// Referentially stable across renders: the editor's settings-sync effect
// depends on these objects, and a fresh {} per render loops it forever, which
// vitest reports only as "Worker exited unexpectedly" (#923, comment of 09-04).
const APP_NAMES = {}
const UTILITY_ICONS = {}
const SETTINGS = {
  appPaths: APP_PATHS,
  appNames: APP_NAMES,
  customSlots: 1,
  utilityIcons: UTILITY_ICONS
}

// Two profiles that differ in a field the editor tracks, so a baseline carried
// over from one into the other is observable as dirty.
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
  launchAutomatically: false
}

let currentSet = { activeProfileId: 'p1', profiles: [RACE_DAY, ENDURANCE] }
let rerenderRow: (() => void) | undefined

// What the row saves is what it renders next, so a switch through the menu
// changes `profileSet.activeProfileId` exactly as the real hook would.
const saveProfileSetMock = vi.fn(async (next: typeof currentSet) => {
  currentSet = next
  rerenderRow?.()
})
// The switch commits only the id, and the real hook then renders the set main
// replies with (#843).
const setActiveProfileMock = vi.fn(async (activeProfileId: string) => {
  currentSet = { ...currentSet, activeProfileId }
  rerenderRow?.()
  return { success: true, profileSet: currentSet }
})

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: vi.fn(async () => SETTINGS),
  getProfiles: vi.fn(async () => ({ ac: currentSet })),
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

// Open, so the menu items are in the DOM and the switch goes through the row's
// own switch path rather than a re-render the test arranges.
vi.mock('../../src/renderer/src/hooks/useProfileMenu', () => ({
  useProfileMenu: () => ({
    profileMenuOpen: true,
    setProfileMenuOpen: vi.fn(),
    openProfileMenu: vi.fn(),
    closeProfileMenu: vi.fn(),
    newProfileFormOpen: false,
    setNewProfileName: vi.fn(),
    setNewProfileFormOpen: vi.fn(),
    newProfileName: '',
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
import { AppDirtyProvider, useAppDirty } from '../../src/renderer/src/contexts/AppDirtyContext'
import type { Game } from '../../src/renderer/src/lib/config'

const GAME: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }

let container: HTMLDivElement
let root: Root | null = null
let dirty = { isProfileEditorDirty: false, scope: null as string | null }

function DirtyProbe() {
  const { isProfileEditorDirty, activeProfileEditorScope } = useAppDirty()
  dirty = { isProfileEditorDirty, scope: activeProfileEditorScope }
  return null
}

function Harness() {
  const [, forceRender] = useReducer((count: number) => count + 1, 0)
  rerenderRow = forceRender
  return (
    <AppDirtyProvider>
      <DirtyProbe />
      <GameRow
        game={GAME}
        isActive={true}
        isRunning={false}
        isGameRunning={false}
        runningAppIcons={[]}
        hasClosableApps={false}
        gamePathMissing={false}
        isDimmed={false}
        launchState={IDLE_LAUNCH_STATE}
        launchLock={PASS_THROUGH_LAUNCH_LOCK}
        onRunningStateRefresh={vi.fn()}
        onToggleEditor={vi.fn()}
        onCloseEditor={vi.fn()}
        cacheInitialized={true}
      />
    </AppDirtyProvider>
  )
}

// The editor loads through two awaited store reads and then sets state, so a
// few macrotask turns let it settle before anything is read.
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mountRow(): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness />)
  })
  await settle()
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

function launchWithProfileToggle(): HTMLElement {
  const toggle = container.querySelector<HTMLElement>(
    '[role="switch"][aria-label="Launch game with profile"]'
  )
  expect(toggle).not.toBeNull()
  return toggle!
}

beforeEach(() => {
  vi.clearAllMocks()
  currentSet = { activeProfileId: 'p1', profiles: [RACE_DAY, ENDURANCE] }
  dirty = { isProfileEditorDirty: false, scope: null }
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  rerenderRow = undefined
  container.remove()
})

describe('the profile editor in GameRow starts clean after a profile switch (#880, #923)', () => {
  test('switching profiles with the editor open reports no unsaved changes', async () => {
    await mountRow()
    expect(launchWithProfileToggle().getAttribute('aria-checked')).toBe('true')
    expect(dirty.isProfileEditorDirty).toBe(false)

    await clickProfile('Endurance')

    // The switch really happened and the editor really reloaded the other
    // profile; without both, "not dirty" would prove nothing.
    expect(setActiveProfileMock).toHaveBeenCalledWith('p2')
    expect(launchWithProfileToggle().getAttribute('aria-checked')).toBe('false')
    expect(dirty.isProfileEditorDirty).toBe(false)
  })

  test('an edit to the same profile still reports unsaved changes', async () => {
    await mountRow()
    expect(dirty.isProfileEditorDirty).toBe(false)

    await act(async () => {
      launchWithProfileToggle().click()
    })
    await settle()

    expect(dirty.isProfileEditorDirty).toBe(true)
    expect(dirty.scope).toBe('ac:p1')
  })
})
