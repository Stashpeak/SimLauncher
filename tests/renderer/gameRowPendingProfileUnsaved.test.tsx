/**
 * #980: a profile made with the editor's "+" is provisional until it is kept
 * (saved, launched or switched away from, #453), and leaving the editor
 * discards it. That used to happen with no save bar and no question; the only
 * warning was a toast that expired. It now counts as unsaved work: the save
 * bar shows, and every way out the editor guards asks the Unsaved Changes
 * question, with Save keeping the profile and Discard removing it. Launching
 * and switching away still keep it without asking.
 *
 * Opening another row's editor closes this one, and it did so without asking,
 * for any unsaved edit, not only a "+" profile. It now asks first, and the
 * other editor opens only once this one has closed.
 *
 * Real GameRow, useGameProfile, ProfileEditor, ConfirmDialog, StickySaveBar,
 * AppDirtyProvider and useLaunchBlock. The store is a fake main process with
 * one macrotask per invoke (as in gameRowProfileWritesDuringLaunch.test.tsx),
 * and two rows share one open-editor key the way GameList wires them.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const h = vi.hoisted(() => {
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  type StoredSet = { activeProfileId: string; profiles: Array<{ id: string }> }
  const fake = { profiles: {} as Record<string, unknown> }
  const tick = <T,>(fn: () => T): Promise<T> =>
    new Promise((resolve) => setTimeout(() => resolve(fn()), 0))
  const SETTINGS = {
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    appNames: {},
    customSlots: 1,
    utilityIcons: {}
  }
  return {
    clone,
    fake,
    SETTINGS,
    notify: vi.fn(),
    announce: vi.fn(),
    launchProfile: vi.fn(async () => ({ success: true })),
    store: {
      getSettings: () => tick(() => clone(SETTINGS)),
      getProfiles: () => tick(() => clone(fake.profiles)),
      saveProfile: (gameKey: string, set: unknown) =>
        tick(() => {
          fake.profiles[gameKey] = clone(set)
          return { success: true }
        }),
      setActiveProfile: (gameKey: string, profileId: string) =>
        tick(() => {
          const stored = fake.profiles[gameKey] as StoredSet
          stored.activeProfileId = profileId
          return { success: true, profileSet: clone(stored) }
        })
    }
  }
})

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: h.store.getSettings,
  getProfiles: h.store.getProfiles,
  saveProfile: h.store.saveProfile,
  setActiveProfile: h.store.setActiveProfile,
  saveSettings: vi.fn(),
  saveProfiles: vi.fn(),
  getMigrationFlags: vi.fn(),
  setMigrationFlags: vi.fn(),
  onStoreConfigChanged: vi.fn(() => () => {}),
  exportConfig: vi.fn(),
  previewImportConfig: vi.fn(),
  applyImportConfig: vi.fn(),
  cancelImportConfig: vi.fn()
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  launchProfile: (...args: unknown[]) => h.launchProfile(...(args as [])),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  getProfileSwitchDiff: vi.fn(async () => ({ close: [], cancelPrompts: [], start: [] })),
  switchProfileApps: vi.fn(),
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn()
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: h.notify, announce: h.announce }),
  NotifyProvider: ({ children }: { children: React.ReactNode }) => children
}))

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => h.SETTINGS
}))

// Open, so the menu items are in the DOM (same stand-in as
// gameRowProfileWritesDuringLaunch.test.tsx).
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
  Element.prototype.scrollIntoView ??= () => {}
})

import { GameRow } from '../../src/renderer/src/components/game-list/GameRow'
import { StickySaveBar } from '../../src/renderer/src/components/StickySaveBar'
import {
  AppDirtyProvider,
  useAppDirty,
  type AppDirtyContextValue
} from '../../src/renderer/src/contexts/AppDirtyContext'
import { useLaunchBlock } from '../../src/renderer/src/hooks/useLaunchBlock'
import type { Game } from '../../src/renderer/src/lib/config'

const AC: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }
const AMS2: Game = { key: 'ams2', name: 'Automobilista 2', icon: 'assets/ams2.png' }

type Stored = {
  activeProfileId: string
  profiles: Array<{ id: string; name: string; launchAutomatically?: boolean }>
}
const stored = (key = 'ac'): Stored => h.clone(h.fake.profiles[key] as Stored)
const names = (key = 'ac') => stored(key).profiles.map((profile) => profile.name)
const activeName = (key = 'ac') => {
  const set = stored(key)
  return set.profiles.find((profile) => profile.id === set.activeProfileId)?.name
}

let dirty: AppDirtyContextValue | null = null
function DirtyProbe() {
  dirty = useAppDirty()
  return null
}

// GameList's wiring: one open editor across the rows, toggled by each gear.
function Harness() {
  const { getRowLaunchState, launchLock } = useLaunchBlock()
  const [activeEditorKey, setActiveEditorKey] = useState<string | null>(null)
  return (
    <AppDirtyProvider>
      <DirtyProbe />
      {[AC, AMS2].map((game) => (
        <GameRow
          key={game.key}
          game={game}
          isActive={activeEditorKey === game.key}
          isRunning={false}
          isGameRunning={false}
          runningAppIcons={[]}
          hasClosableApps={false}
          gamePathMissing={false}
          isDimmed={false}
          launchState={getRowLaunchState(game.key)}
          launchLock={launchLock}
          onRunningStateRefresh={async () => {}}
          onToggleEditor={() =>
            setActiveEditorKey((current) => (current === game.key ? null : game.key))
          }
          onCloseEditor={() =>
            setActiveEditorKey((current) => (current === game.key ? null : current))
          }
          cacheInitialized={true}
        />
      ))}
      <StickySaveBar onRequestDiscard={() => {}} />
    </AppDirtyProvider>
  )
}

let container: HTMLDivElement
let root: Root | null = null

async function settle(rounds = 15): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}

const row = (game: Game) =>
  container.querySelector(`[role="listitem"][aria-label="${game.name}"]`) as HTMLElement
const gear = (game: Game) =>
  row(game).querySelector(`button[aria-controls="profile-editor-${game.key}"]`)
const editor = (game: Game) =>
  container.querySelector(`#profile-editor-${game.key} [role="region"]`)
const plus = (game: Game) => editor(game)?.querySelector('button[aria-label="New profile"]')
const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]')
const saveBar = () => document.body.querySelector('[role="region"][aria-label="Unsaved changes"]')
const inDialog = (label: string) =>
  Array.from(dialog()?.querySelectorAll('button') ?? []).find(
    (button) => button.textContent?.trim() === label
  )
const menuItem = (game: Game, name: string) =>
  Array.from(document.body.querySelectorAll('button[role="menuitemradio"]')).find(
    (button) =>
      button.textContent?.trim() === name &&
      button.closest('[role="menu"]')?.getAttribute('aria-label') === `${game.name} profiles`
  )
const launchToggle = (game: Game) =>
  editor(game)?.querySelector<HTMLElement>('[role="switch"][aria-label="Launch game with profile"]')

const twoProfiles = () => ({
  activeProfileId: 'default',
  profiles: [
    { id: 'default', name: 'Default', utilities: [{ id: 'simhub', enabled: true }] },
    { id: 'race', name: 'Race', utilities: [{ id: 'simhub', enabled: false }] }
  ]
})

beforeEach(async () => {
  vi.clearAllMocks()
  h.fake.profiles = { ac: twoProfiles(), ams2: twoProfiles() }
  dirty = null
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
})

async function addPendingProfile(): Promise<void> {
  await click(gear(AC))
  await click(plus(AC))
  expect(names()).toEqual(['Default', 'Race', 'New Profile'])
  expect(activeName()).toBe('New Profile')
}

describe('a "+" profile counts as unsaved work (#980)', () => {
  test('the save bar shows as soon as "+" is pressed', async () => {
    await addPendingProfile()

    expect(saveBar()).not.toBeNull()
    expect(dirty?.activeProfileEditorScope).toBe(`ac:${stored().activeProfileId}`)
    expect(h.announce).toHaveBeenCalledWith('Added New Profile. You have unsaved changes.')
    expect(h.notify).not.toHaveBeenCalled()
  })

  test('closing the editor asks, and Discard removes it and restores the previous profile', async () => {
    await addPendingProfile()

    await click(gear(AC))
    expect(dialog()?.textContent).toContain('Unsaved Changes')
    await click(inDialog('Discard'))

    expect(names()).toEqual(['Default', 'Race'])
    expect(activeName()).toBe('Default')
    expect(editor(AC)).toBeNull()
    expect(saveBar()).toBeNull()
  })

  test('closing the editor asks, and Save keeps it', async () => {
    await addPendingProfile()

    await click(gear(AC))
    await click(inDialog('Save Changes'))

    expect(names()).toEqual(['Default', 'Race', 'New Profile'])
    expect(activeName()).toBe('New Profile')
    expect(editor(AC)).toBeNull()
    expect(saveBar()).toBeNull()
  })

  test('closing the editor asks, and Cancel keeps the editor on the pending profile', async () => {
    await addPendingProfile()

    await click(gear(AC))
    await click(inDialog('Cancel'))

    expect(editor(AC)).not.toBeNull()
    expect(saveBar()).not.toBeNull()

    // Still pending: a later Discard removes it.
    await click(gear(AC))
    await click(inDialog('Discard'))
    expect(names()).toEqual(['Default', 'Race'])
  })

  test('the save bar Discard removes it and keeps the editor open', async () => {
    await addPendingProfile()

    await act(async () => {
      await dirty?.requestDiscardAll('revert')
    })
    await settle()

    expect(names()).toEqual(['Default', 'Race'])
    expect(activeName()).toBe('Default')
    expect(editor(AC)).not.toBeNull()
    expect(saveBar()).toBeNull()
  })

  test('"+" again asks, and Discard & Create New replaces the first one', async () => {
    await addPendingProfile()

    await click(plus(AC))
    expect(inDialog('Discard & Create New')).toBeDefined()
    await click(inDialog('Discard & Create New'))
    expect(names()).toEqual(['Default', 'Race', 'New Profile'])

    // The profile it restores is still the one the user started from.
    await click(gear(AC))
    await click(inDialog('Discard'))
    expect(names()).toEqual(['Default', 'Race'])
    expect(activeName()).toBe('Default')
  })

  test('switching away keeps it, without asking', async () => {
    await addPendingProfile()

    await click(menuItem(AC, 'Race'))

    expect(dialog()).toBeNull()
    expect(names()).toEqual(['Default', 'Race', 'New Profile'])
    expect(activeName()).toBe('Race')
    expect(saveBar()).toBeNull()
  })

  test('Escape asks too, as any close does', async () => {
    await addPendingProfile()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    await settle()
    await click(inDialog('Discard'))

    expect(names()).toEqual(['Default', 'Race'])
    expect(editor(AC)).toBeNull()
  })

  test('with a field edited too, Discard & Switch drops the edit and keeps the profile', async () => {
    await addPendingProfile()
    await click(launchToggle(AC))

    await click(menuItem(AC, 'Race'))
    await click(inDialog('Discard & Switch'))

    expect(names()).toEqual(['Default', 'Race', 'New Profile'])
    expect(activeName()).toBe('Race')
    expect(stored().profiles[2].launchAutomatically).toBeUndefined()
    expect(saveBar()).toBeNull()
  })

  test('launching keeps it, without asking', async () => {
    await addPendingProfile()

    await click(row(AC).querySelector('button.launcher-play-btn'))

    expect(dialog()).toBeNull()
    expect(h.launchProfile).toHaveBeenCalledTimes(1)
    expect(names()).toEqual(['Default', 'Race', 'New Profile'])
    expect(activeName()).toBe('New Profile')
    expect(saveBar()).toBeNull()
  })
})

describe("opening another row's editor asks about this one first (#980)", () => {
  async function editAc(): Promise<void> {
    await click(gear(AC))
    await click(launchToggle(AC))
    expect(saveBar()).not.toBeNull()
  }

  test('Cancel keeps this editor open with its edit, and the other stays closed', async () => {
    await editAc()

    await click(gear(AMS2))
    expect(dialog()?.textContent).toContain('Unsaved Changes')
    await click(inDialog('Cancel'))

    expect(editor(AC)).not.toBeNull()
    expect(editor(AMS2)).toBeNull()
    expect(launchToggle(AC)?.getAttribute('aria-checked')).toBe('false')
    expect(saveBar()).not.toBeNull()
  })

  test('Discard closes this editor unsaved and opens the other', async () => {
    await editAc()

    await click(gear(AMS2))
    await click(inDialog('Discard'))

    expect(editor(AC)).toBeNull()
    expect(editor(AMS2)).not.toBeNull()
    expect(stored().profiles[0].launchAutomatically).toBeUndefined()
    expect(saveBar()).toBeNull()
  })

  test('Save writes the edit, then opens the other', async () => {
    await editAc()

    await click(gear(AMS2))
    await click(inDialog('Save Changes'))

    expect(stored().profiles[0].launchAutomatically).toBe(false)
    expect(editor(AC)).toBeNull()
    expect(editor(AMS2)).not.toBeNull()
  })

  test('a "+" profile is asked about too, and Discard removes it', async () => {
    await addPendingProfile()

    await click(gear(AMS2))
    await click(inDialog('Discard'))

    expect(names()).toEqual(['Default', 'Race'])
    expect(editor(AMS2)).not.toBeNull()
  })

  test('with nothing unsaved the other editor opens at once', async () => {
    await click(gear(AC))

    await click(gear(AMS2))

    expect(dialog()).toBeNull()
    expect(editor(AC)).toBeNull()
    expect(editor(AMS2)).not.toBeNull()
  })
})
