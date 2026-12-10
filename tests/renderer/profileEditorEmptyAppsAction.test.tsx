/**
 * #1093: on a fresh install the profile editor's apps list is empty, because
 * an app is listed only once Settings has a path for it, and the empty state
 * was a line of text with nothing to click. It now offers one action that
 * opens Settings at Utility Apps.
 *
 * The section is checked on its own, then through the real GameRow and
 * ProfileEditor, which pass the action down from the row. The navigation
 * itself, and its Unsaved Changes question, belong to the App: the row only
 * hands the click up, whatever the editor holds.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const h = vi.hoisted(() => {
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const fake = { profiles: {} as Record<string, unknown> }
  const tick = <T,>(fn: () => T): Promise<T> =>
    new Promise((resolve) => setTimeout(() => resolve(fn()), 0))
  // A fresh install: a game is set up, no app has a path yet.
  const SETTINGS = { appPaths: {}, appNames: {}, customSlots: 1, utilityIcons: {} }
  return {
    clone,
    fake,
    SETTINGS,
    store: {
      getSettings: () => tick(() => clone(SETTINGS)),
      getProfiles: () => tick(() => clone(fake.profiles)),
      saveProfile: (gameKey: string, set: unknown) =>
        tick(() => {
          fake.profiles[gameKey] = clone(set)
          return { success: true }
        })
    }
  }
})

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: h.store.getSettings,
  getProfiles: h.store.getProfiles,
  saveProfile: h.store.saveProfile,
  setActiveProfile: vi.fn(),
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
  launchProfile: vi.fn(),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  getProfileSwitchDiff: vi.fn(),
  switchProfileApps: vi.fn(),
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn()
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: vi.fn(), announce: vi.fn() }),
  NotifyProvider: ({ children }: { children: React.ReactNode }) => children
}))

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => h.SETTINGS
}))

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView ??= () => {}
})

import { GameRow } from '../../src/renderer/src/components/game-list/GameRow'
import { ProfileUtilitiesSection } from '../../src/renderer/src/components/profile-editor/ProfileUtilitiesSection'
import { StickySaveBar } from '../../src/renderer/src/components/StickySaveBar'
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'
import { useLaunchBlock } from '../../src/renderer/src/hooks/useLaunchBlock'
import type { Game, Utility } from '../../src/renderer/src/lib/config'

const AC: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }
const ACTION = 'Set Up Utility Apps'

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

async function render(node: React.ReactNode): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(node)
  })
  await settle()
}

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container.remove()
})

const buttonNamed = (scope: ParentNode | null | undefined, name: string) =>
  Array.from(scope?.querySelectorAll('button') ?? []).find(
    (button) => button.textContent?.trim() === name
  )

describe('the empty apps list in ProfileUtilitiesSection (#1093)', () => {
  type SectionProps = Parameters<typeof ProfileUtilitiesSection>[0]
  const SIMHUB: Utility = { key: 'simhub', name: 'SimHub' }

  function props(overrides: Partial<SectionProps>): SectionProps {
    return {
      appPaths: {},
      appNames: {},
      appIconCache: {},
      utilityIcons: {},
      failedIcons: {},
      fetchingIcons: false,
      dragUtilityId: null,
      dropTarget: null,
      utilityByKey: new Map([[SIMHUB.key, SIMHUB]]),
      availableUtilities: [],
      enabledUtilityEntries: [],
      disabledUtilityEntries: [],
      onToggleUtility: vi.fn(),
      onMoveEnabledUtility: vi.fn(),
      onStartUtilityDrag: vi.fn(),
      onDropTargetChange: vi.fn(),
      onDragUtilityIdChange: vi.fn(),
      onIconFailed: vi.fn(),
      ...overrides
    }
  }

  test('offers one action, a native button, that opens the apps settings', async () => {
    const onOpenAppsSettings = vi.fn()
    await render(<ProfileUtilitiesSection {...props({ onOpenAppsSettings })} />)

    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(1)
    const action = buttonNamed(container, ACTION)
    expect(action?.getAttribute('type')).toBe('button')
    expect(action?.hasAttribute('disabled')).toBe(false)
    expect(action?.getAttribute('tabindex')).toBeNull()

    await click(action)
    expect(onOpenAppsSettings).toHaveBeenCalledTimes(1)
  })

  test('says where the apps come from', async () => {
    await render(<ProfileUtilitiesSection {...props({ onOpenAppsSettings: vi.fn() })} />)

    expect(container.textContent).toContain(
      'Utility apps appear here once their path is set in Settings.'
    )
  })

  test('is not offered once an app is listed', async () => {
    await render(
      <ProfileUtilitiesSection
        {...props({
          onOpenAppsSettings: vi.fn(),
          appPaths: { simhub: 'C:/Tools/SimHub.exe' },
          availableUtilities: [SIMHUB],
          disabledUtilityEntries: [{ id: 'simhub', enabled: false }]
        })}
      />
    )

    expect(buttonNamed(container, ACTION)).toBeUndefined()
  })
})

describe('the action through the real GameRow and ProfileEditor (#1093)', () => {
  const onOpenAppsSettings = vi.fn()

  function Harness() {
    const { getRowLaunchState, launchLock } = useLaunchBlock()
    const [isActive, setIsActive] = useState(false)
    return (
      <AppDirtyProvider>
        <GameRow
          game={AC}
          isActive={isActive}
          isRunning={false}
          isGameRunning={false}
          runningAppIcons={[]}
          hasClosableApps={false}
          gamePathMissing={false}
          isDimmed={false}
          launchState={getRowLaunchState(AC.key)}
          launchLock={launchLock}
          onRunningStateRefresh={async () => {}}
          onToggleEditor={() => setIsActive((open) => !open)}
          onCloseEditor={() => setIsActive(false)}
          onOpenAppsSettings={onOpenAppsSettings}
          cacheInitialized={true}
        />
        <StickySaveBar onRequestDiscard={() => {}} />
      </AppDirtyProvider>
    )
  }

  const editor = () => container.querySelector(`#profile-editor-${AC.key} [role="region"]`)
  const gear = () => container.querySelector(`button[aria-controls="profile-editor-${AC.key}"]`)
  const dialog = () => document.body.querySelector('[role="alertdialog"]')
  const launchToggle = () =>
    editor()?.querySelector<HTMLElement>('[role="switch"][aria-label="Launch game with profile"]')

  beforeEach(async () => {
    onOpenAppsSettings.mockClear()
    h.fake.profiles = {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    }
    await render(<Harness />)
    await click(gear())
    expect(editor()).not.toBeNull()
  })

  test('the empty editor offers the action and hands the click to the row', async () => {
    await click(buttonNamed(editor(), ACTION))

    expect(onOpenAppsSettings).toHaveBeenCalledTimes(1)
    expect(dialog()).toBeNull()
    expect(editor()).not.toBeNull()
  })

  test('with an unsaved edit the row still only hands the click up, and keeps the edit', async () => {
    await click(launchToggle())
    expect(launchToggle()?.getAttribute('aria-checked')).toBe('false')

    await click(buttonNamed(editor(), ACTION))

    expect(onOpenAppsSettings).toHaveBeenCalledTimes(1)
    expect(dialog()).toBeNull()
    expect(launchToggle()?.getAttribute('aria-checked')).toBe('false')
  })
})
