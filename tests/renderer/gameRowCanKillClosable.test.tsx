/**
 * The row derives its Close Apps affordance from the strip's icon count, so the
 * strip must only ever hold entries Close Apps would close. A secondary named
 * off Task Manager used to sit in the strip while `getProfileCompanionTargets`
 * refused it (#929), and the row offered a red Close Apps that closed nothing
 * (#947).
 *
 * The damage is not the dead button. `canKill` REPLACES the primary action
 * rather than adding a control (`GameRowActions.tsx`), so the row also lost its
 * Launch button, which is exactly the state the comment there says must never
 * be reached (#673).
 *
 * Since #932/#946 main files every secondary under the game role and GameList
 * keeps the game out of the strip, so that case can no longer reach this
 * component; gameListGameRole.test.tsx pins it there. What stays here is the
 * row's own half: a companion in the strip offers Close Apps, including a
 * curated target whose close failed, and an empty strip offers Launch.
 *
 * Asserted on the primary button's accessible name, because that is the one
 * thing that says which of the two actions the row is actually offering.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('../../src/renderer/src/lib/electron', () => ({
  launchProfile: vi.fn(),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  getProfileSwitchDiff: vi.fn(),
  switchProfileApps: vi.fn()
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
  useNotify: () => ({ notify: vi.fn(), announce: vi.fn() }),
  NotifyProvider: ({ children }: { children: React.ReactNode }) => children
}))

const PROFILE_SET = {
  activeProfileId: 'default',
  profiles: [{ id: 'default', name: 'Default' }]
}

vi.mock('../../src/renderer/src/hooks/useGameProfile', () => ({
  useGameProfile: () => ({
    profileSet: PROFILE_SET,
    profileState: { killControlsEnabled: true, relaunchControlsEnabled: true },
    loadProfileSet: vi.fn().mockResolvedValue(PROFILE_SET),
    getProfileRuntimeConfig: vi.fn().mockResolvedValue(PROFILE_SET),
    saveProfileSet: vi.fn().mockResolvedValue(undefined)
  })
}))

vi.mock('../../src/renderer/src/hooks/useProfileMenu', () => ({
  useProfileMenu: () => ({
    profileMenuOpen: false,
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
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'
import type { RunningAppIcon } from '../../src/renderer/src/components/game-list/RunningAppsStrip'
import type { Game } from '../../src/renderer/src/lib/config'

const GAME: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }

const PATH_SCOPED: RunningAppIcon = {
  icon: 'assets/simhub.png',
  name: 'SimHubWPF.exe',
  path: 'A:/Apps/SimHub/SimHubWPF.exe',
  gameKey: 'ac',
  tracked: true
}

// What `registerUnclosedProcess` publishes when closing a curated utility by
// image name fails (Codex P2 on #950): the name sits where a path would, and
// the failure rides along as the warning. Still a Close Apps target.
const UNCLOSED_CURATED: RunningAppIcon = {
  icon: null,
  name: 'Garage61 telemetry agent.exe',
  path: 'Garage61 telemetry agent.exe',
  gameKey: 'ac',
  tracked: true,
  warning:
    'Windows denied SimLauncher permission to close this app. It may be running as administrator.',
  elevated: true
}

let container: HTMLDivElement
let root: Root | null = null

async function renderRow(
  runningAppIcons: RunningAppIcon[],
  hasClosableApps = runningAppIcons.length > 0
): Promise<void> {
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
          isGameRunning={false}
          runningAppIcons={runningAppIcons}
          hasClosableApps={hasClosableApps}
          gamePathMissing={false}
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

function primaryButtonLabel(): string {
  const button = container.querySelector('button.launcher-play-btn') as HTMLButtonElement | null
  expect(button).not.toBeNull()
  return button?.getAttribute('aria-label') ?? ''
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
})

describe('the row offers Close Apps for the companions in its strip (#947)', () => {
  // Codex P2 on #950. Not every bare name in the strip is a name-scoped
  // secondary: a curated `/IM` target that failed to close is published under
  // its image name, and Close Apps still targets it. That failure is visible
  // and retryable, so it has to keep Close Apps as the primary, as it did
  // before #947 was fixed.
  test('a failed close of a curated name target keeps Close Apps', async () => {
    await renderRow([UNCLOSED_CURATED])

    expect(primaryButtonLabel()).toBe('Close companion apps for Assetto Corsa')
  })

  test('a path-scoped companion still offers Close Apps', async () => {
    await renderRow([PATH_SCOPED])

    // Guards the fix against being widened into hiding real companions. Green
    // before and after; it is a lock, not a red.
    expect(primaryButtonLabel()).toBe('Close companion apps for Assetto Corsa')
  })

  // Codex P2 on #1094. A chip main will not close: here, an app this profile
  // enables that another profile lists under "Secondary executables to watch",
  // which the kill path protects across profiles (#932). The row cannot see
  // that, main's closable answer can, and Launch must survive it.
  test('a companion chip that Close Apps would not close leaves the row on Launch', async () => {
    await renderRow([PATH_SCOPED], false)

    expect(primaryButtonLabel()).toBe('Launch Assetto Corsa: Default profile')
  })

  test('an empty strip is unchanged', async () => {
    await renderRow([])

    expect(primaryButtonLabel()).toBe('Launch Assetto Corsa: Default profile')
  })
})
