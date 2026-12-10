/**
 * #1122: after a new user saved their first game path in Settings, nothing
 * said the game was now on the Games screen or how to get there, and the same
 * held for the first companion app after the profile editor's "Set Up Utility
 * Apps" button (#1093) brought them to Settings.
 *
 * Only for the save that takes a section from no path to at least one, read
 * from what main saved:
 * - the toast names what is ready: "Settings saved. Assetto Corsa is ready on
 *   the Games screen." Every other save still says "Settings saved!".
 * - a note under the saved row says where to go next, with a Back to Games
 *   button that takes the App's own way back (`onClose`).
 * - a Save from the sticky bar removes the bar and the Save button that had
 *   focus, so focus moves to that button. The footer's Save keeps focus.
 * - the note goes when its path is edited, at the next save, and when the user
 *   leaves Settings.
 *
 * Real AppDirtyProvider, SettingsProvider, SettingsView, GamesSection,
 * AppsSection and StickySaveBar; the other section bodies are stubbed as in
 * settingsDeepLink. The store is a fake main process, one macrotask per invoke.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const h = vi.hoisted(() => {
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const fake = {
    settings: {} as Record<string, unknown>,
    // Game path keys main refuses to save, the way it drops a non-.exe path.
    refuseGamePaths: new Set<string>()
  }
  const tick = <T,>(fn: () => T): Promise<T> =>
    new Promise((resolve) => setTimeout(() => resolve(fn()), 0))
  const store = {
    getSettings: () => tick(() => clone(fake.settings)),
    getProfiles: () => tick(() => ({})),
    saveSettings: (patch: Record<string, unknown>) =>
      tick(() => {
        const next = clone(patch) as Record<string, unknown>
        const dropped: Array<{ field: string; key: string; reason: string }> = []
        const gamePaths = { ...((next.gamePaths as Record<string, string>) ?? {}) }
        for (const key of fake.refuseGamePaths) {
          if (gamePaths[key]) {
            delete gamePaths[key]
            dropped.push({ field: 'gamePaths', key, reason: 'not-an-exe' })
          }
        }
        next.gamePaths = gamePaths
        Object.assign(fake.settings, next)
        return { settings: clone(fake.settings), dropped }
      }),
    saveProfiles: () => tick(() => undefined)
  }
  return { fake, store, notify: vi.fn(), announce: vi.fn(), onClose: vi.fn() }
})

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: h.store.getSettings,
  getProfiles: h.store.getProfiles,
  saveSettings: h.store.saveSettings,
  saveProfile: vi.fn(),
  saveProfiles: h.store.saveProfiles,
  onStoreConfigChanged: () => () => {},
  exportConfig: async () => null,
  previewImportConfig: async () => null,
  applyImportConfig: async () => null,
  cancelImportConfig: async () => {}
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  getFileIcon: async () => '',
  getAssetData: async () => '',
  browsePath: async () => null,
  setPendingMinimizeToTray: async () => {},
  setZoom: async () => {},
  openExternalUrl: async () => {},
  openLogsFolder: async () => {}
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: h.notify, announce: h.announce }),
  NotifyProvider: ({ children }: { children: ReactNode }) => children
}))

vi.mock('../../src/renderer/src/contexts/ThemeContext', () => ({
  useTheme: () => ({
    accentPreset: '#008c99',
    accentCustom: '',
    accentBgTint: false,
    themeMode: 'dark',
    resolvedAccent: '#008c99',
    setAccentPreset: () => {},
    setAccentCustom: () => {},
    setAccentBgTint: () => {},
    setThemeMode: () => {},
    syncThemeFromStore: async () => {}
  })
}))

vi.mock('../../src/renderer/src/components/settings/useUpdateStatus', () => ({
  useUpdateStatus: () => ({
    appVersion: '1.0.0',
    checkingUpdate: false,
    installingUpdate: false,
    updateProgress: null,
    updateStatus: null,
    handleManualCheck: () => {},
    handleInstallUpdate: () => {}
  })
}))
vi.mock('../../src/renderer/src/components/settings/AboutSection', () => ({
  AboutSection: () => null
}))
vi.mock('../../src/renderer/src/components/settings/AppearanceSection', () => ({
  AppearanceSection: () => null
}))
vi.mock('../../src/renderer/src/components/settings/BehaviorSection', () => ({
  BehaviorSection: () => null
}))
vi.mock('../../src/renderer/src/components/settings/ConfigSection', () => ({
  ConfigSection: () => null
}))

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView ??= () => {}
})

import { SettingsView } from '../../src/renderer/src/components/SettingsView'
import { StickySaveBar } from '../../src/renderer/src/components/StickySaveBar'
import { SettingsProvider } from '../../src/renderer/src/components/settings/SettingsContext'
import { AppDirtyProvider, useAppDirty } from '../../src/renderer/src/contexts/AppDirtyContext'
import { describeFirstReady } from '../../src/renderer/src/components/settings/readyHints'

function SettingsHost({ children }: { children: ReactNode }): ReactNode {
  const { reportSettingsDirty } = useAppDirty()
  return <SettingsProvider onDirtyChange={reportSettingsDirty}>{children}</SettingsProvider>
}

function Tree({ isActive = true }: { isActive?: boolean }): ReactNode {
  return (
    <AppDirtyProvider>
      <SettingsHost>
        <SettingsView
          onClose={h.onClose}
          updateInfo={null}
          targetSection={null}
          onTargetConsumed={() => {}}
          isActive={isActive}
        />
      </SettingsHost>
      <StickySaveBar onRequestDiscard={() => {}} />
    </AppDirtyProvider>
  )
}

let root: Root | null = null
let container: HTMLDivElement

async function settle(rounds = 25): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderTree(): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Tree />)
  })
  await settle()
  // Games and Utility Apps start collapsed (and inert): open both.
  for (const key of ['games', 'apps']) {
    const header = container.querySelector<HTMLButtonElement>(
      `section[data-section="${key}"] > h2 > button`
    )
    if (header?.getAttribute('aria-expanded') === 'false') {
      await act(async () => header.click())
    }
  }
  await settle(3)
}

// Sets a controlled input's value the way typing does.
async function type(label: string, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  expect(input).not.toBeNull()
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle(3)
}

const footerSave = () =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
    (button.getAttribute('aria-label') ?? '').startsWith('Save Changes')
  )!
const barSave = () =>
  Array.from(
    document.body.querySelectorAll<HTMLButtonElement>(
      '[role="region"][aria-label="Unsaved changes"] button'
    )
  ).find((button) => button.textContent?.trim() === 'Save Changes')
const section = (key: string) => container.querySelector(`section[data-section="${key}"]`)!
const backToGamesIn = (key: string) =>
  Array.from(section(key).querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === 'Back to Games'
  )
const rowOf = (label: string) =>
  container.querySelector(`input[aria-label="${label}"]`)!.closest('div.flex-col')!

async function press(button: HTMLButtonElement | undefined): Promise<void> {
  expect(button).toBeDefined()
  await act(async () => {
    button!.focus()
    button!.click()
  })
  await settle()
}

const AC_PATH = 'Assetto Corsa executable path'
const ACC_PATH = 'Assetto Corsa Competizione executable path'
const SIMHUB_PATH = 'SimHub executable path'
const AC_NOTE =
  'Assetto Corsa is ready on the Games screen. Open its Profile Settings there to choose the apps that start with it.'
const SIMHUB_NOTE = "SimHub is ready. Pick it in a game's Profile Settings on the Games screen."

beforeEach(() => {
  vi.clearAllMocks()
  // A fresh install: no game, no app.
  h.fake.settings = {
    appPaths: {},
    appNames: {},
    appArgs: {},
    gamePaths: {},
    customSlots: 1,
    accentPreset: '#008c99',
    accentCustom: '',
    accentBgTint: false,
    themeMode: 'dark',
    focusActiveTitle: true,
    launchDelayMs: 1000,
    startWithWindows: false,
    startMinimized: false,
    minimizeToTray: false,
    showTrayIcon: true,
    gracefulCloseEnabled: false,
    autoCheckUpdates: false,
    zoomFactor: 1
  }
  h.fake.refuseGamePaths = new Set()
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container.remove()
  document.body.innerHTML = ''
})

describe('the save that sets up the first game (#1122)', () => {
  test('names it in the toast, once, and notes where to go under its row', async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(footerSave())

    expect(h.notify).toHaveBeenCalledTimes(1)
    const [message, kind, duration] = h.notify.mock.calls[0]
    expect(message).toBe('Settings saved. Assetto Corsa is ready on the Games screen.')
    expect(kind).toBe('success')
    expect(duration).toBeGreaterThan(2500)
    expect(h.announce).not.toHaveBeenCalled()

    expect(rowOf(AC_PATH).textContent).toContain(AC_NOTE)
    const button = backToGamesIn('games')
    expect(button?.closest('div.flex-col')).toBe(rowOf(AC_PATH))
    expect(button?.getAttribute('type')).toBe('button')
    expect(button?.closest('[role="status"], [aria-live]')).toBeNull()
    // Focus may land on it while the toast is still being read, and a screen
    // reader cuts that speech on a focus change: the button says it again.
    const describedBy = button?.getAttribute('aria-describedby')
    expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(AC_NOTE)
  })

  test("the note's Back to Games takes the App's way back", async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(footerSave())

    await press(backToGamesIn('games'))
    expect(h.onClose).toHaveBeenCalledTimes(1)
  })

  test("after the footer's Save, focus stays on it", async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(footerSave())

    expect(document.activeElement).toBe(footerSave())
  })

  test("after the sticky bar's Save, focus moves to the note's button", async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(barSave())

    expect(barSave()).toBeUndefined()
    expect(document.activeElement).toBe(backToGamesIn('games'))
  })

  test('the note goes when its path is edited', async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(footerSave())
    expect(backToGamesIn('games')).toBeDefined()

    await type(AC_PATH, 'C:/Games/AC/acs2.exe')
    expect(backToGamesIn('games')).toBeUndefined()
    // And does not come back when the edit is undone.
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    expect(backToGamesIn('games')).toBeUndefined()
  })

  test('the note goes when the user leaves Settings', async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(footerSave())
    expect(backToGamesIn('games')).toBeDefined()

    await act(async () => {
      root!.render(<Tree isActive={false} />)
    })
    await act(async () => {
      root!.render(<Tree isActive={true} />)
    })
    expect(backToGamesIn('games')).toBeUndefined()
  })

  test('the note goes at the next save', async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(footerSave())
    expect(backToGamesIn('games')).toBeDefined()
    await type(ACC_PATH, 'C:/Games/ACC/acc.exe')
    await press(footerSave())

    expect(backToGamesIn('games')).toBeUndefined()
    expect(h.notify).toHaveBeenLastCalledWith('Settings saved!', 'success', 2500)
  })
})

describe('every other save is unchanged (#1122)', () => {
  test('control: with a game already set up, a second game is "Settings saved!" and no note', async () => {
    h.fake.settings.gamePaths = { ac: 'C:/Games/AC/acs.exe' }
    await renderTree()
    await type(ACC_PATH, 'C:/Games/ACC/acc.exe')
    await press(footerSave())

    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.notify).toHaveBeenCalledWith('Settings saved!', 'success', 2500)
    expect(backToGamesIn('games')).toBeUndefined()
  })

  test('a first path main refused gets no note and no ready sentence', async () => {
    h.fake.refuseGamePaths = new Set(['ac'])
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.txt')
    await press(footerSave())

    expect(h.notify).toHaveBeenCalledTimes(1)
    const [message, kind] = h.notify.mock.calls[0]
    expect(kind).toBe('warn')
    expect(message).not.toContain('ready')
    expect(backToGamesIn('games')).toBeUndefined()
  })
})

describe('the save that sets up the first companion app (#1122)', () => {
  test('names it in the toast and notes where to pick it under its row', async () => {
    h.fake.settings.gamePaths = { ac: 'C:/Games/AC/acs.exe' }
    await renderTree()
    await type(SIMHUB_PATH, 'C:/Tools/SimHub/SimHubWPF.exe')
    await press(barSave())

    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.notify.mock.calls[0][0]).toBe('Settings saved. SimHub is ready on the Games screen.')
    expect(rowOf(SIMHUB_PATH).textContent).toContain(SIMHUB_NOTE)
    expect(backToGamesIn('games')).toBeUndefined()
    expect(document.activeElement).toBe(backToGamesIn('apps'))
  })

  test('a first game and a first app in one save: one toast naming both, focus on the game note', async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await type(SIMHUB_PATH, 'C:/Tools/SimHub/SimHubWPF.exe')
    await press(barSave())

    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.notify.mock.calls[0][0]).toBe(
      'Settings saved. Assetto Corsa and SimHub are ready on the Games screen.'
    )
    expect(backToGamesIn('games')).toBeDefined()
    expect(backToGamesIn('apps')).toBeDefined()
    expect(document.activeElement).toBe(backToGamesIn('games'))
  })
})

// Break-it pass on the first commit of this PR.
describe('first-save notes: the cases a break-it pass found (#1122)', () => {
  test('removing an empty custom slot does not make an app already set up "first"', () => {
    const ready = describeFirstReady(
      { gamePaths: {}, appPaths: { customapp2: 'C:/Tools/Overlay.exe' } },
      {
        gamePaths: {},
        appPaths: { customapp1: 'C:/Tools/Overlay.exe' },
        appNames: {},
        customSlots: 1
      }
    )
    expect(ready.names).toEqual([])
    expect(ready.hints).toEqual({})
  })

  test('a second Save that changes no path keeps the note', async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await press(footerSave())
    await press(footerSave())

    expect(backToGamesIn('games')).toBeDefined()
  })

  test('a refused entry next to a first game: one warning naming both, shown longer', async () => {
    h.fake.refuseGamePaths = new Set(['acc'])
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await type(ACC_PATH, 'C:/Games/ACC/acc.txt')
    await press(footerSave())

    expect(h.notify).toHaveBeenCalledTimes(1)
    const [message, kind, duration] = h.notify.mock.calls[0]
    expect(kind).toBe('warn')
    expect(message).toMatch(
      /^Not saved: Assetto Corsa Competizione \(.+\)\. Assetto Corsa is ready on the Games screen\.$/
    )
    expect(duration).toBeGreaterThan(5000)
    expect(backToGamesIn('games')).toBeDefined()
  })

  test("with Games collapsed, the first app's note takes focus after a sticky-bar Save", async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await type(SIMHUB_PATH, 'C:/Tools/SimHub/SimHubWPF.exe')
    const gamesHeader = container.querySelector<HTMLButtonElement>(
      'section[data-section="games"] > h2 > button'
    )!
    await act(async () => gamesHeader.click())
    expect(gamesHeader.getAttribute('aria-expanded')).toBe('false')

    await press(barSave())

    expect(document.activeElement).toBe(backToGamesIn('apps'))
  })

  test('the app note ends when its path is edited, and stays gone after undo', async () => {
    h.fake.settings.gamePaths = { ac: 'C:/Games/AC/acs.exe' }
    await renderTree()
    await type(SIMHUB_PATH, 'C:/Tools/SimHub/SimHubWPF.exe')
    await press(footerSave())
    expect(backToGamesIn('apps')).toBeDefined()

    await type(SIMHUB_PATH, 'C:/Tools/SimHub/Other.exe')
    expect(backToGamesIn('apps')).toBeUndefined()
    await type(SIMHUB_PATH, 'C:/Tools/SimHub/SimHubWPF.exe')
    expect(backToGamesIn('apps')).toBeUndefined()
  })

  test('two first games in one save: one toast naming both, the plural note under the first', async () => {
    await renderTree()
    await type(AC_PATH, 'C:/Games/AC/acs.exe')
    await type(ACC_PATH, 'C:/Games/ACC/acc.exe')
    await press(footerSave())

    expect(h.notify.mock.calls[0][0]).toBe(
      'Settings saved. Assetto Corsa and Assetto Corsa Competizione are ready on the Games screen.'
    )
    expect(rowOf(AC_PATH).textContent).toContain(
      "Your games are ready on the Games screen. Open a game's Profile Settings there to choose the apps that start with it."
    )
    expect(
      Array.from(rowOf(ACC_PATH).querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Back to Games'
      )
    ).toBe(false)
  })
})
