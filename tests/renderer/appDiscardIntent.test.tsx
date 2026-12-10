/**
 * #951 - the sticky bar's Discard keeps a profile editor open.
 *
 * It used to close it twice over: the editor's discard handler called
 * onClose, and the App-level discard then bumped refreshKey, which remounts
 * GameList and resets its open-editor state. A handler that merely stopped
 * closing would have looked like it did nothing. So the App tells every
 * handler WHY it is discarding (`revert` from the sticky bar, `leave` from a
 * tab switch or the close dialog), and skips the remount on a revert unless
 * Settings has something to revert, since the remount is how Settings
 * reverts.
 *
 * GameList is a stub standing in for a row with a dirty editor: it registers
 * the profile-editor scope the way ProfileEditor does, records the intent it
 * is handed, and counts its mounts, which is how a refreshKey remount shows.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const h = vi.hoisted(() => ({
  profileDirty: true,
  intents: [] as unknown[],
  gameListMounts: 0,
  reportSettingsDirty: null as ((dirty: boolean) => void) | null,
  navigate: null as ((view: 'games' | 'settings') => void) | null,
  listNavigate: null as ((view: 'games' | 'settings', target?: 'apps') => void) | null,
  settingsTargets: [] as unknown[]
}))

vi.mock('../../src/renderer/src/lib/store', () => ({
  getOnboardingSeen: vi.fn(async () => true),
  setOnboardingSeen: vi.fn(async () => {}),
  getSettings: vi.fn(async () => ({ gamePaths: { iracing: 'C:/Sim/iracing.exe' }, zoomFactor: 1 })),
  getMissingGamePaths: vi.fn(async () => []),
  saveSettings: vi.fn(async () => {}),
  onStoreConfigChanged: vi.fn(() => () => {})
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  forceClose: vi.fn(async () => {}),
  forceMinimizeToTray: vi.fn(async () => {}),
  getStartupNotice: vi.fn(async () => null),
  getUpdateInfo: vi.fn(async () => null),
  onCloseRequested: vi.fn(() => () => {}),
  onUpdateAvailable: vi.fn(() => () => {}),
  setPendingMinimizeToTray: vi.fn(async () => {}),
  setRendererDirty: vi.fn(async () => {}),
  setZoom: vi.fn(async () => {})
}))

vi.mock('../../src/renderer/src/lib/migrations', () => ({
  runStartupMigrations: vi.fn()
}))

vi.mock('../../src/renderer/src/lib/globalErrors', () => ({
  subscribeGlobalErrors: vi.fn(() => () => {})
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: vi.fn(), announce: vi.fn() }),
  NotifyProvider: ({ children }: { children: ReactNode }) => children
}))

vi.mock('../../src/renderer/src/contexts/ThemeContext', () => ({
  useTheme: () => ({
    accentPreset: '#008c99',
    accentCustom: '',
    accentBgTint: false,
    themeMode: 'dark',
    resolvedAccent: '#008c99',
    setAccentPreset: vi.fn(),
    setAccentCustom: vi.fn(),
    setAccentBgTint: vi.fn(),
    setThemeMode: vi.fn(),
    syncThemeFromStore: vi.fn(async () => {})
  })
}))

vi.mock('../../src/renderer/src/components/WindowControls', () => ({
  WindowControls: ({ onNavigate }: { onNavigate: (view: 'games' | 'settings') => void }) => {
    h.navigate = onNavigate
    return null
  }
}))

vi.mock('../../src/renderer/src/components/GameList', async () => {
  const { useEffect } = await import('react')
  const { useAppDirty } = await import('../../src/renderer/src/contexts/AppDirtyContext')
  return {
    GameList: ({
      onNavigate
    }: {
      onNavigate: (view: 'games' | 'settings', target?: 'apps') => void
    }) => {
      h.listNavigate = onNavigate
      const { reportProfileEditorDirty, registerSaveHandler, registerDiscardHandler } =
        useAppDirty()
      useEffect(() => {
        h.gameListMounts += 1
        reportProfileEditorDirty('iracing:p1', h.profileDirty)
        registerDiscardHandler('profile-editor', (intent) => {
          h.intents.push(intent)
          // The editor reloads the stored profile, which is clean.
          h.profileDirty = false
          reportProfileEditorDirty('iracing:p1', false)
        })
        // Like handleSave: the profile is written, then the editor is clean.
        registerSaveHandler('profile-editor', async () => {
          h.profileDirty = false
          reportProfileEditorDirty('iracing:p1', false)
          return true
        })
        return () => {
          registerDiscardHandler('profile-editor', null)
          registerSaveHandler('profile-editor', null)
        }
      }, [reportProfileEditorDirty, registerSaveHandler, registerDiscardHandler])
      return null
    }
  }
})

// SettingsProvider is the one place App reports Settings dirtiness from, so
// the passthrough hands that reporter to the test.
vi.mock('../../src/renderer/src/components/settings/SettingsContext', () => ({
  SettingsProvider: ({
    children,
    onDirtyChange
  }: {
    children: ReactNode
    onDirtyChange: (dirty: boolean) => void
  }) => {
    h.reportSettingsDirty = onDirtyChange
    return children
  }
}))
// Records the section each render is asked to open (the deep link).
vi.mock('../../src/renderer/src/components/SettingsView', () => ({
  SettingsView: ({ targetSection }: { targetSection: unknown }) => {
    h.settingsTargets.push(targetSection)
    return null
  }
}))

import App from '../../src/renderer/src/App'

let root: Root | null = null
let container: HTMLDivElement

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function renderApp(): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<App />)
  })
  await settle()
}

// The sticky bar and the tab-switch dialog both have a "Discard", so a press
// can be scoped to the open dialog.
function button(name: string, scope: ParentNode = document.body): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll('button')).find(
    (element) => element.textContent?.trim() === name
  )
  if (!found) throw new Error(`No "${name}" button`)
  return found as HTMLButtonElement
}

async function press(name: string, { inDialog = false } = {}): Promise<void> {
  const scope = inDialog ? document.body.querySelector('[role="alertdialog"]') : document.body
  if (!scope) throw new Error('No dialog open')
  await act(async () => {
    button(name, scope).click()
  })
  await settle()
}

beforeEach(() => {
  h.profileDirty = true
  h.intents = []
  h.gameListMounts = 0
  h.settingsTargets = []
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
  document.body.innerHTML = ''
})

describe('App discards say why, and a revert keeps the editor (#951)', () => {
  test('sticky Discard with only a profile dirty reverts it in place: no remount', async () => {
    await renderApp()
    expect(h.gameListMounts).toBe(1)

    await press('Discard')
    // #1047: a yes/no question, so Keep Editing is the one way out (no extra Cancel).
    expect(
      Array.from(document.body.querySelectorAll('[role="alertdialog"] button'), (dialogAction) =>
        dialogAction.textContent?.trim()
      )
    ).toEqual(['Discard Changes', 'Keep Editing'])
    await press('Discard Changes', { inDialog: true })

    expect(h.intents).toEqual(['revert'])
    // The remount is what closed the editor even after the handler stopped
    // closing it (the comment on #951).
    expect(h.gameListMounts).toBe(1)
  })

  test('sticky Discard with Settings dirty too still remounts, which is how Settings reverts', async () => {
    await renderApp()
    await act(async () => {
      h.reportSettingsDirty!(true)
    })

    await press('Discard')
    await press('Discard Changes', { inDialog: true })

    expect(h.intents).toEqual(['revert'])
    expect(h.gameListMounts).toBe(2)
  })

  test('a discard on the way out (tab switch) is a leave, and remounts as before', async () => {
    await renderApp()
    await act(async () => {
      h.navigate!('settings')
    })
    await settle()

    await press('Discard', { inDialog: true })

    expect(h.intents).toEqual(['leave'])
    expect(h.gameListMounts).toBe(2)
  })
})

// #1093: the profile editor's empty apps list opens Settings at Utility Apps
// through GameList's navigation, so with unsaved work the question is the
// App's, and the section has to survive it.
describe('the apps deep link through the Unsaved Changes question (#1093)', () => {
  const settingsShown = () =>
    container.querySelector('[aria-label="Settings"]')?.closest('[inert]') === null
  const openApps = async () => {
    await act(async () => {
      h.listNavigate!('settings', 'apps')
    })
    await settle()
  }

  test('asks first, and Discard lands on Settings with Utility Apps as the target', async () => {
    await renderApp()
    await openApps()

    expect(document.body.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Unsaved Changes'
    )
    expect(settingsShown()).toBe(false)
    expect(h.settingsTargets).not.toContain('apps')

    await press('Discard', { inDialog: true })

    expect(h.intents).toEqual(['leave'])
    expect(settingsShown()).toBe(true)
    expect(h.settingsTargets.at(-1)).toBe('apps')
  })

  test('Save writes the profile, then lands on Utility Apps too', async () => {
    await renderApp()
    await openApps()

    await press('Save Changes', { inDialog: true })

    expect(h.profileDirty).toBe(false)
    expect(settingsShown()).toBe(true)
    expect(h.settingsTargets.at(-1)).toBe('apps')
  })

  test('Cancel stays on Games with the edit kept', async () => {
    await renderApp()
    await openApps()

    await press('Cancel', { inDialog: true })

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(settingsShown()).toBe(false)
    expect(h.profileDirty).toBe(true)
    expect(h.settingsTargets).not.toContain('apps')
  })
})
