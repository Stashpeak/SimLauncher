/**
 * #1100: Save All with a profile editor left open must not revert unsaved
 * Settings.
 *
 * The route: open a profile editor on Games and leave it untouched, go to
 * Settings (allowed, nothing is unsaved), add or remove a custom app slot and
 * change the theme, press Save. Live-sync (useProfileEditor) copies Settings'
 * unsaved slots into the open editor, so it counts as unsaved too, and Save All
 * saves it first. Its save-profile broadcast used to reload every Settings
 * field from a store Settings had not written yet: the theme snapped back on
 * screen, the save bar stayed up, and the next Save wrote the old values.
 *
 * Real AppDirtyProvider, SettingsProvider, SettingsView (section bodies
 * stubbed, as in settingsDeepLink) and ProfileEditor. The store is a fake main
 * process: in-memory config, one macrotask per invoke, and each
 * store-config-changed broadcast delivered before the invoke's reply, the
 * order Electron gives (the handler sends the event, then returns).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const h = vi.hoisted(() => {
  type Payload = { reason: string; keys: string[] }
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const fake = {
    settings: {} as Record<string, unknown>,
    profiles: {} as Record<string, unknown>,
    listeners: new Set<(payload: Payload) => void>(),
    // Broadcasts named here are never delivered (the cause control).
    dropEvents: new Set<string>()
  }
  function invoke<T>(handler: () => { result: T; events?: Payload[] }): Promise<T> {
    return new Promise((resolve) => {
      setTimeout(() => {
        const { result, events = [] } = handler()
        for (const event of events.filter((e) => !fake.dropEvents.has(e.reason))) {
          setTimeout(() => fake.listeners.forEach((listener) => listener(event)), 0)
        }
        setTimeout(() => resolve(result), 0)
      }, 0)
    })
  }
  const store = {
    getSettings: () => invoke(() => ({ result: clone(fake.settings) })),
    getProfiles: () => invoke(() => ({ result: clone(fake.profiles) })),
    saveSettings: (patch: Record<string, unknown>) =>
      invoke(() => {
        Object.assign(fake.settings, clone(patch))
        return {
          result: { settings: clone(fake.settings), dropped: [] },
          events: [{ reason: 'save-settings', keys: Object.keys(patch) }]
        }
      }),
    saveProfile: (gameKey: string, profileSet: unknown) =>
      invoke(() => {
        fake.profiles[gameKey] = clone(profileSet)
        return { result: undefined, events: [{ reason: 'save-profile', keys: ['profiles'] }] }
      }),
    // main's save-profiles REPLACES the stored profiles (config.ts, store.set).
    saveProfiles: (profiles: Record<string, unknown>) =>
      invoke(() => {
        fake.profiles = clone(profiles)
        return { result: undefined, events: [{ reason: 'save-profiles', keys: ['profiles'] }] }
      }),
    onStoreConfigChanged: (listener: (payload: Payload) => void) => {
      fake.listeners.add(listener)
      return () => fake.listeners.delete(listener)
    },
    broadcast: (payload: Payload) => fake.listeners.forEach((listener) => listener(payload))
  }
  const theme = {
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
  }
  return { fake, store, theme }
})

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: h.store.getSettings,
  getProfiles: h.store.getProfiles,
  saveSettings: h.store.saveSettings,
  saveProfile: h.store.saveProfile,
  saveProfiles: h.store.saveProfiles,
  onStoreConfigChanged: h.store.onStoreConfigChanged,
  exportConfig: async () => null,
  previewImportConfig: async () => null,
  applyImportConfig: async () => null,
  cancelImportConfig: async () => {}
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  getFileIcon: async () => '',
  getAssetData: async () => '',
  browsePath: async () => null,
  launchProfile: async () => ({ success: true, launchedCount: 1 }),
  setPendingMinimizeToTray: async () => {},
  setZoom: async () => {},
  openExternalUrl: async () => {},
  openLogsFolder: async () => {}
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: () => {}, announce: () => {} }),
  NotifyProvider: ({ children }: { children: ReactNode }) => children
}))

vi.mock('../../src/renderer/src/contexts/ThemeContext', () => ({
  useTheme: () => h.theme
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
vi.mock('../../src/renderer/src/components/settings/AppsSection', () => ({
  AppsSection: () => null
}))
vi.mock('../../src/renderer/src/components/settings/BehaviorSection', () => ({
  BehaviorSection: () => null
}))
vi.mock('../../src/renderer/src/components/settings/ConfigSection', () => ({
  ConfigSection: () => null
}))
vi.mock('../../src/renderer/src/components/settings/GamesSection', () => ({
  GamesSection: () => null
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

import { ProfileEditor } from '../../src/renderer/src/components/ProfileEditor'
import { SettingsView } from '../../src/renderer/src/components/SettingsView'
import { SettingsProvider } from '../../src/renderer/src/components/settings/SettingsContext'
import { useAppsSettings } from '../../src/renderer/src/components/settings/AppsContext'
import { useAppearanceSettings } from '../../src/renderer/src/components/settings/AppearanceContext'
import { useBehaviorSettings } from '../../src/renderer/src/components/settings/BehaviorContext'
import { useSettingsMeta } from '../../src/renderer/src/components/settings/SettingsMetaContext'
import { AppDirtyProvider, useAppDirty } from '../../src/renderer/src/contexts/AppDirtyContext'

const ctx: {
  dirty: ReturnType<typeof useAppDirty> | null
  apps: ReturnType<typeof useAppsSettings> | null
  appearance: ReturnType<typeof useAppearanceSettings> | null
  behavior: ReturnType<typeof useBehaviorSettings> | null
  meta: ReturnType<typeof useSettingsMeta> | null
} = { dirty: null, apps: null, appearance: null, behavior: null, meta: null }

function Capture(): ReactNode {
  ctx.dirty = useAppDirty()
  ctx.apps = useAppsSettings()
  ctx.appearance = useAppearanceSettings()
  ctx.behavior = useBehaviorSettings()
  ctx.meta = useSettingsMeta()
  return null
}

// App.tsx wires SettingsProvider's onDirtyChange to reportSettingsDirty.
function SettingsHost({ children }: { children: ReactNode }): ReactNode {
  const { reportSettingsDirty } = useAppDirty()
  return <SettingsProvider onDirtyChange={reportSettingsDirty}>{children}</SettingsProvider>
}

// GameRow: onProfilesChanged is loadProfileSet (a get-profiles round trip);
// onClose closes (unmounts) the editor.
function EditorHost(): ReactNode {
  const [open, setOpen] = useState(true)
  if (!open) return null
  return (
    <ProfileEditor
      gameKey="iracing"
      activeProfileId="p1"
      onProfilesChanged={() => h.store.getProfiles()}
      onClose={() => setOpen(false)}
    />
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

async function renderTree({ editorOpen = true } = {}): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(
      <AppDirtyProvider>
        <SettingsHost>
          <Capture />
          <SettingsView
            onClose={() => {}}
            updateInfo={null}
            targetSection={null}
            onTargetConsumed={() => {}}
          />
          {editorOpen && <EditorHost />}
        </SettingsHost>
      </AppDirtyProvider>
    )
  })
  await settle()
  expect(ctx.meta!.loading).toBe(false)
  expect(ctx.dirty!.isAnyDirty).toBe(false)
}

type StoredProfileSet = {
  activeProfileId: string
  profiles: Array<{ id: string; name: string; utilities: Array<{ id: string; enabled: boolean }> }>
}
function enabledIds(gameKey = 'iracing'): string[] {
  return (h.fake.profiles[gameKey] as StoredProfileSet).profiles[0].utilities
    .filter((u) => u.enabled)
    .map((u) => u.id)
}

async function save(): Promise<void> {
  await act(async () => {
    expect(await ctx.dirty!.requestSaveAll()).toBe(true)
  })
  await settle()
}

// Presses Save, and Save again while the bar is still up (it shows exactly
// when isAnyDirty), and returns what disk and screen hold after each press.
async function saveTwice<T>(snapshot: () => T): Promise<{ afterFirst: T; afterSecond: T }> {
  await save()
  const afterFirst = snapshot()
  if (ctx.dirty!.isAnyDirty) await save()
  return { afterFirst, afterSecond: snapshot() }
}

beforeEach(() => {
  ctx.dirty = ctx.apps = ctx.appearance = ctx.behavior = ctx.meta = null
  h.fake.listeners.clear()
  h.fake.dropEvents.clear()
  h.fake.settings = {
    appPaths: { simhub: 'C:/Tools/SimHub.exe', crewchief: 'C:/Tools/CrewChief.exe' },
    appNames: {},
    appArgs: {},
    gamePaths: { iracing: 'C:/Games/iRacingUI.exe' },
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
    autoCheckUpdates: true,
    zoomFactor: 1
  }
  h.fake.profiles = {
    iracing: {
      activeProfileId: 'p1',
      profiles: [{ id: 'p1', name: 'Race Day', utilities: [{ id: 'simhub', enabled: true }] }]
    }
  }
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
  document.body.innerHTML = ''
})

describe('Save All with a profile editor left open (#1100)', () => {
  async function addCustomAppAndSwitchTheme() {
    await act(async () => {
      ctx.apps!.onAddCustomSlot()
    })
    await act(async () => {
      ctx.apps!.onAppPathChange('customapp2', 'C:/Tools/Overlay.exe')
    })
    await act(async () => {
      ctx.appearance!.onThemeModeChange('light')
    })
    await settle(3)
    return {
      settingsDirty: ctx.dirty!.isSettingsDirty,
      editorDirty: ctx.dirty!.isProfileEditorDirty
    }
  }

  const addRouteSnapshot = () => ({
    stored: {
      customSlots: h.fake.settings.customSlots,
      customapp2: (h.fake.settings.appPaths as Record<string, string>).customapp2,
      themeMode: h.fake.settings.themeMode,
      p1Enabled: enabledIds()
    },
    ui: {
      customSlots: ctx.apps!.customSlots,
      customapp2: ctx.apps!.appPaths.customapp2,
      themeMode: ctx.appearance!.themeMode,
      anyDirty: ctx.dirty!.isAnyDirty
    }
  })

  const ADDED = {
    stored: {
      customSlots: 2,
      customapp2: 'C:/Tools/Overlay.exe',
      themeMode: 'light',
      p1Enabled: ['simhub']
    },
    ui: { customSlots: 2, customapp2: 'C:/Tools/Overlay.exe', themeMode: 'light', anyDirty: false }
  }

  test('control: no editor open, add a custom app and switch the theme, Save', async () => {
    await renderTree({ editorOpen: false })
    expect(await addCustomAppAndSwitchTheme()).toEqual({ settingsDirty: true, editorDirty: false })
    expect(await saveTwice(addRouteSnapshot)).toEqual({ afterFirst: ADDED, afterSecond: ADDED })
  })

  test('editor open but never touched, add a custom app and switch the theme, Save', async () => {
    await renderTree()
    // Live-sync dirties the editor with no edit of the user's in it.
    expect(await addCustomAppAndSwitchTheme()).toEqual({ settingsDirty: true, editorDirty: true })
    expect(await saveTwice(addRouteSnapshot)).toEqual({ afterFirst: ADDED, afterSecond: ADDED })
  })

  test('control: same route with the save-profile broadcast never delivered', async () => {
    h.fake.dropEvents.add('save-profile')
    await renderTree()
    expect(await addCustomAppAndSwitchTheme()).toEqual({ settingsDirty: true, editorDirty: true })
    expect(await saveTwice(addRouteSnapshot)).toEqual({ afterFirst: ADDED, afterSecond: ADDED })
  })

  test('editor open but never touched, remove a custom slot and switch the theme, Save', async () => {
    // Slot 2 is empty, so removing it needs no confirmation, and slot 3's app
    // moves down into it. iRacing (the open editor's game) and ACC both use
    // slot 3; RaceRoom does not, so the removal leaves it untouched.
    h.fake.settings.customSlots = 3
    h.fake.settings.appPaths = {
      simhub: 'C:/Tools/SimHub.exe',
      customapp3: 'C:/Tools/Overlay.exe'
    }
    const set = (utilities: Array<{ id: string; enabled: boolean }>) => ({
      activeProfileId: 'p1',
      profiles: [{ id: 'p1', name: 'Race Day', utilities }]
    })
    h.fake.profiles = {
      iracing: set([
        { id: 'simhub', enabled: true },
        { id: 'customapp3', enabled: true }
      ]),
      acc: set([{ id: 'customapp3', enabled: true }]),
      raceroom: set([{ id: 'simhub', enabled: true }])
    }
    await renderTree()

    await act(async () => {
      ctx.apps!.onRemoveCustomSlot(2)
    })
    await act(async () => {
      ctx.appearance!.onThemeModeChange('light')
    })
    await settle(3)
    expect({
      settingsDirty: ctx.dirty!.isSettingsDirty,
      editorDirty: ctx.dirty!.isProfileEditorDirty
    }).toEqual({ settingsDirty: true, editorDirty: true })

    const snapshot = () => ({
      stored: {
        customSlots: h.fake.settings.customSlots,
        appPaths: h.fake.settings.appPaths,
        themeMode: h.fake.settings.themeMode,
        enabled: {
          iracing: enabledIds('iracing'),
          acc: enabledIds('acc'),
          raceroom: enabledIds('raceroom')
        }
      },
      ui: {
        customSlots: ctx.apps!.customSlots,
        themeMode: ctx.appearance!.themeMode,
        anyDirty: ctx.dirty!.isAnyDirty
      }
    })
    const REMOVED = {
      stored: {
        customSlots: 2,
        appPaths: { simhub: 'C:/Tools/SimHub.exe', customapp2: 'C:/Tools/Overlay.exe' },
        themeMode: 'light',
        enabled: {
          iracing: ['simhub', 'customapp2'],
          acc: ['customapp2'],
          raceroom: ['simhub']
        }
      },
      ui: { customSlots: 2, themeMode: 'light', anyDirty: false }
    }
    expect(await saveTwice(snapshot)).toEqual({ afterFirst: REMOVED, afterSecond: REMOVED })
  })

  test('a profile save while Settings is unsaved keeps the edits, and Save keeps that profile save', async () => {
    // CodeRabbit on #1115: a running-profile switch can finish after the user
    // has moved to Settings and started editing. Settings' next save must not
    // write its older profiles copy back over it.
    await renderTree({ editorOpen: false })
    await act(async () => {
      ctx.appearance!.onThemeModeChange('light')
    })
    await act(async () => {
      ctx.behavior!.onLaunchDelayMsChange(2500)
    })
    await settle(3)
    expect(ctx.meta!.isDirty).toBe(true)

    h.fake.profiles.iracing = {
      activeProfileId: 'p2',
      profiles: [
        { id: 'p1', name: 'Race Day', utilities: [{ id: 'simhub', enabled: true }] },
        { id: 'p2', name: 'Quali', utilities: [{ id: 'crewchief', enabled: true }] }
      ]
    }
    await act(async () => {
      h.store.broadcast({ reason: 'save-profile', keys: ['profiles'] })
    })
    await settle()

    const view = () => ({
      ui: {
        themeMode: ctx.appearance!.themeMode,
        launchDelayMs: ctx.behavior!.launchDelayMs,
        activeProfileId: (ctx.apps!.profiles.iracing as StoredProfileSet).activeProfileId,
        appsSectionDirty: ctx.meta!.dirtySections.apps,
        saveBar: ctx.dirty!.isAnyDirty
      },
      stored: {
        themeMode: h.fake.settings.themeMode,
        launchDelayMs: h.fake.settings.launchDelayMs,
        activeProfileId: (h.fake.profiles.iracing as StoredProfileSet).activeProfileId
      }
    })
    expect(view()).toEqual({
      ui: {
        themeMode: 'light',
        launchDelayMs: 2500,
        activeProfileId: 'p2',
        appsSectionDirty: false,
        saveBar: true
      },
      stored: { themeMode: 'dark', launchDelayMs: 1000, activeProfileId: 'p2' }
    })

    await save()
    expect(view()).toEqual({
      ui: {
        themeMode: 'light',
        launchDelayMs: 2500,
        activeProfileId: 'p2',
        appsSectionDirty: false,
        saveBar: false
      },
      stored: { themeMode: 'light', launchDelayMs: 2500, activeProfileId: 'p2' }
    })
  })

  test('a save-profile broadcast on clean Settings still reloads and re-baselines (#480)', async () => {
    await renderTree({ editorOpen: false })
    h.fake.profiles.iracing = {
      activeProfileId: 'p1',
      profiles: [{ id: 'p1', name: 'Quali', utilities: [{ id: 'crewchief', enabled: true }] }]
    }
    await act(async () => {
      h.store.broadcast({ reason: 'save-profile', keys: ['profiles'] })
    })
    await settle()
    expect({
      profileName: (ctx.apps!.profiles.iracing as StoredProfileSet).profiles[0].name,
      saveBar: ctx.dirty!.isAnyDirty
    }).toEqual({ profileName: 'Quali', saveBar: false })
  })

  test('an imported config still replaces unsaved Settings fields', async () => {
    await renderTree({ editorOpen: false })
    await act(async () => {
      ctx.appearance!.onThemeModeChange('light')
    })
    await settle(3)

    h.fake.settings.themeMode = 'dark'
    h.fake.settings.launchDelayMs = 4000
    await act(async () => {
      h.store.broadcast({ reason: 'import-config', keys: ['*'] })
    })
    await settle()

    expect({
      themeMode: ctx.appearance!.themeMode,
      launchDelayMs: ctx.behavior!.launchDelayMs,
      settingsDirty: ctx.meta!.isDirty
    }).toEqual({ themeMode: 'dark', launchDelayMs: 4000, settingsDirty: false })
  })
})
