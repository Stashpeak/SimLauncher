/**
 * #843: a profile switch during an in-flight launch could kill the launch.
 *
 * `save-profile` calls `abortActiveLaunches(gameKey)` when the switch leaves a
 * utility behind, and `activeLaunchControllers` holds one controller per GAME,
 * so that abort takes down the whole sequence rather than the leaving entry.
 * The game never starts.
 *
 * The main process already refuses this: `switch-profile-apps` bails on
 * `isAnyLaunchActive() || hasOtherActiveLaunchControllers()`. The renderer got
 * around it, because a row whose game is not running skips the diff branch
 * entirely and falls through to a bare `saveProfileSet`, which is the abort's
 * only transport. So the two paths disagreed, and this closes that.
 *
 * What is asserted is the WINDOW, not the gate's boolean. The dangerous span is
 * exactly [launch IPC dispatched -> launch IPC resolved]: `abortActiveLaunches`
 * only reaches controllers still in the registry, and every one of them is
 * unregistered in a `finally` when its sequence returns. So the launch promise
 * is left deliberately unsettled and the question asked is whether the save can
 * be emitted at all while it hangs.
 *
 * The liveness half matters just as much: an implementation that refused every
 * switch forever would pass the first assertion and be worse than the bug.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const notifyMock = vi.fn()
const launchProfileMock = vi.fn()
const saveProfileSetMock = vi.fn().mockResolvedValue(undefined)
// The switch's commit (#843): every switch below goes through this, never
// through `saveProfileSet`, so the checks that a switch did or did not reach the
// store are on this mock.
const setActiveProfileMock = vi.fn()
const getProfileSwitchDiffMock = vi.fn()
const switchProfileAppsMock = vi.fn()
// Controllable too: a switch that started nothing releases its lock BEFORE
// this runs, so this is the window in which a competing launch can appear.
const onRunningStateRefreshMock = vi.fn()
// The row's half of main's switch claim (#987): every exit that does not reach
// the commit gives the claim back through this.
const releaseProfileSwitchMock = vi.fn().mockResolvedValue(undefined)
const relaunchMissingProfileMock = vi.fn()

vi.mock('../../src/renderer/src/lib/electron', () => ({
  launchProfile: (...args: unknown[]) => launchProfileMock(...args),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: (...args: unknown[]) => relaunchMissingProfileMock(...args),
  getProfileSwitchDiff: (...args: unknown[]) => getProfileSwitchDiffMock(...args),
  switchProfileApps: (...args: unknown[]) => switchProfileAppsMock(...args),
  releaseProfileSwitch: (...args: unknown[]) => releaseProfileSwitchMock(...args)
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
  activeProfileId: 'default',
  profiles: [
    { id: 'default', name: 'Default' },
    { id: 'race', name: 'Race' }
  ]
}

// Controllable, because the interesting window is the one this IPC round-trip
// opens: the gate is read before it and the save happens after it.
const getProfileRuntimeConfigMock = vi.fn()

vi.mock('../../src/renderer/src/hooks/useGameProfile', () => ({
  useGameProfile: () => ({
    profileSet: PROFILE_SET,
    profileState: { killControlsEnabled: true, relaunchControlsEnabled: true },
    loadProfileSet: vi.fn().mockResolvedValue(PROFILE_SET),
    getProfileRuntimeConfig: (...args: unknown[]) => getProfileRuntimeConfigMock(...args),
    saveProfileSet: saveProfileSetMock,
    setActiveProfile: setActiveProfileMock
  })
}))

// Open, so the menu items are in the DOM for the switch to be driven through.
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
import { useLaunchBlock, type LaunchLockHandle } from '../../src/renderer/src/hooks/useLaunchBlock'
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'
import type { Game } from '../../src/renderer/src/lib/config'
import { CLOSING_PLAN, switchPlan } from './switchPlanFixtures'

const GAME: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }
const LAUNCH_LABEL = 'Launch Assetto Corsa: Default profile'

let container: HTMLDivElement
let root: Root | null = null
// The harness's lock, so a test can stand in for ANOTHER game's launch (#875
// item 4) the way GameList's shared lock carries it to every row.
let lock: LaunchLockHandle | null = null

// What main puts on a reply when its settle window runs (#875). A reply without
// it releases the lock at once, which is what main says when nothing started.
const SETTLE_MS = 10000

/**
 * GameList's own wiring, with the REAL `useLaunchBlock`, so the lock these
 * tests race against is the one the app uses.
 *
 * It used to be a stand-in, and the stand-in is where the bugs hid. An earlier
 * version cleared the lock the moment a launch ended, which made a whole class
 * of case untestable: a confirmed running switch takes the lock itself and then
 * holds it through the settle window, so the row's own guard can be looking at
 * its own lock. With the window modelled away the tests agreed with the code
 * and both were wrong (Codex P1 on #864).
 */
function Harness({ isRunning = false }: { isRunning?: boolean }) {
  const { getRowLaunchState, launchLock } = useLaunchBlock()
  lock = launchLock

  return (
    <AppDirtyProvider>
      <GameRow
        game={GAME}
        isActive={false}
        // Not running is the case that used to skip the diff branch and fall
        // through to a bare save. Running is the case that reaches the save
        // through a DIFFERENT set of awaits when the diff turns out empty.
        isRunning={isRunning}
        isGameRunning={false}
        runningAppIcons={[]}
        hasClosableApps={false}
        gamePathMissing={false}
        isDimmed={false}
        launchState={getRowLaunchState(GAME.key)}
        launchLock={launchLock}
        onRunningStateRefresh={onRunningStateRefreshMock}
        onToggleEditor={vi.fn()}
        onCloseEditor={vi.fn()}
        cacheInitialized={true}
      />
    </AppDirtyProvider>
  )
}

async function mountRow(isRunning = false): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness isRunning={isRunning} />)
  })
}

async function clickLaunch(): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${LAUNCH_LABEL}"]`)
  expect(button).not.toBeNull()
  await act(async () => {
    button!.click()
  })
}

/**
 * A launch of this game that the row's own button did not start: a row that
 * remounted mid-switch, whose switch flag starts false. The button itself is
 * shut for the whole switch (#840), so it can no longer be the competitor the
 * #864 cases below race against. Takes the lock the way the button does.
 */
async function launchFromOutsideTheRow(): Promise<void> {
  await act(async () => {
    void lock!.run(GAME.key, () => launchProfileMock(GAME.key))
  })
}

async function clickProfile(name: string): Promise<void> {
  // The menu is portalled out of the row (#884; into #root, or body when the
  // test mounts none), so it is outside `container`.
  const option = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')
  ).find((button) => button.textContent?.includes(name))
  expect(option).toBeDefined()
  await act(async () => {
    option!.click()
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  saveProfileSetMock.mockResolvedValue(undefined)
  setActiveProfileMock.mockResolvedValue({ success: true, profileSet: PROFILE_SET })
  getProfileRuntimeConfigMock.mockResolvedValue(PROFILE_SET)
  switchProfileAppsMock.mockResolvedValue({
    success: true,
    launchedCount: 1,
    settleRemainingMs: SETTLE_MS
  })
  onRunningStateRefreshMock.mockResolvedValue(undefined)
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  lock = null
  container.remove()
  vi.useRealTimers()
})

describe('a profile switch cannot reach the store while a launch is in flight (#843)', () => {
  test('the bare save is never emitted while the launch promise is unsettled', async () => {
    // Never resolved for the duration of the assertion: this is the exact span
    // in which the main-process abort can still reach the sequence.
    let settleLaunch: ((result: unknown) => void) | undefined
    launchProfileMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleLaunch = resolve
        })
    )

    await mountRow()
    await clickLaunch()

    await clickProfile('Race')

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    // The refusal says what is true: the launch is still running (#875).
    expect(notifyMock).toHaveBeenCalledWith(
      'Assetto Corsa is still launching. Try again when it finishes.',
      'warn'
    )

    // Refused at the FIRST gate, before the profile read. The later gate would
    // catch this one too, so without this line the early bail is unpinned and
    // could be deleted with the suite still green. It earns its place by
    // sparing an IPC round-trip and, on a running row, by not raising a switch
    // confirmation dialog for a switch that is going to be refused anyway.
    expect(getProfileRuntimeConfigMock).not.toHaveBeenCalled()

    // Leave nothing hanging for the next test.
    await act(async () => {
      settleLaunch?.({ success: true, launchedCount: 1 })
    })
  })

  // The gate is read before an IPC round-trip and acted on after it, so a
  // launch that starts in between leaves the closure holding an answer from
  // before it existed. This is the same check-then-suspend shape that produced
  // five separate findings on #714 and was the reason #715 moved the launch
  // path's own check into the same synchronous block as the start.
  test('a launch that starts during the profile read still stops the save (#864)', async () => {
    let settleProfileRead: ((value: unknown) => void) | undefined
    getProfileRuntimeConfigMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleProfileRead = resolve
        })
    )
    let settleLaunch: ((result: unknown) => void) | undefined
    launchProfileMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleLaunch = resolve
        })
    )

    await mountRow()

    // The switch starts while nothing is launching, so it passes the first gate
    // and parks on the profile read.
    await clickProfile('Race')
    expect(setActiveProfileMock).not.toHaveBeenCalled()

    // Only NOW does a launch begin, which the parked closure cannot see.
    await launchFromOutsideTheRow()

    await act(async () => {
      settleProfileRead?.(PROFILE_SET)
    })

    expect(setActiveProfileMock).not.toHaveBeenCalled()

    await act(async () => {
      settleLaunch?.({ success: true, launchedCount: 1 })
    })
  })

  // The earlier re-check is not the last suspension on a RUNNING row. When the
  // app diff comes back empty, `switchProfileApps` is skipped entirely, so
  // main's own launch guard never runs, and `getProfileSwitchDiff` plus
  // `onRunningStateRefresh` are both still awaited before the save. A launch
  // starting in there arrives at the save unopposed (Codex on #864).
  test('an empty diff on a running row does not carry the save past a new launch (#864)', async () => {
    let settleDiff: ((value: unknown) => void) | undefined
    getProfileSwitchDiffMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleDiff = resolve
        })
    )
    let settleLaunch: ((result: unknown) => void) | undefined
    launchProfileMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleLaunch = resolve
        })
    )

    await mountRow(true)

    // Parks on the diff read, having passed the first gate.
    await clickProfile('Race')
    expect(setActiveProfileMock).not.toHaveBeenCalled()

    await launchFromOutsideTheRow()

    // Empty on both sides, which is what skips switchProfileApps and with it
    // main's refusal.
    await act(async () => {
      settleDiff?.(switchPlan())
    })

    expect(setActiveProfileMock).not.toHaveBeenCalled()

    await act(async () => {
      settleLaunch?.({ success: true, launchedCount: 1 })
    })
  })

  // The guard must not fire on the lock this switch took itself. A confirmed
  // running switch takes the lock, then holds it through main's settle window,
  // so rejecting any active lock would move the apps and never save the
  // profile: a half-switch on the ordinary path rather than the rare one (Codex
  // P1 on #864). This case also needs the guard least, since running
  // `switchProfileApps` means main's own guard already ran.
  test('a confirmed running switch still saves, despite holding its own lock (#864)', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(CLOSING_PLAN)

    await mountRow(true)

    await clickProfile('Race')

    // Staged, not performed: the running switch asks first.
    expect(switchProfileAppsMock).not.toHaveBeenCalled()

    const confirm = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Switch Profile')
    )
    expect(confirm).toBeDefined()
    await act(async () => {
      confirm!.click()
    })

    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).toHaveBeenCalledTimes(1)
  })

  // Ownership has to end when the LOCK is released, not when the switch stops
  // running. A switch for which main reports no settle window releases the lock
  // at once, so it is free again while `onRunningStateRefresh` is still awaited
  // and the Launch button is live. A launch begun in there owns a brand new
  // lock, and treating it as the switch's own would skip the guard and abort it
  // (Codex P2 on #864). The previous ownership test could not see this: its
  // switch kept the original lock held.
  test('a switch that started nothing stops claiming the lock it released (#864)', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
    // Success, but nothing started: this is what releases the lock early.
    switchProfileAppsMock.mockResolvedValue({ success: true, launchedCount: 0 })

    let settleRefresh: (() => void) | undefined
    onRunningStateRefreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleRefresh = () => resolve()
        })
    )
    let settleLaunch: ((result: unknown) => void) | undefined
    launchProfileMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleLaunch = resolve
        })
    )

    await mountRow(true)
    await clickProfile('Race')

    const confirm = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Switch Profile')
    )
    await act(async () => {
      confirm!.click()
    })

    // Parked on the refresh, with the switch's own lock already handed back.
    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).not.toHaveBeenCalled()

    // A competing launch takes a NEW lock in that window.
    await launchFromOutsideTheRow()

    await act(async () => {
      settleRefresh?.()
    })

    expect(setActiveProfileMock).not.toHaveBeenCalled()

    await act(async () => {
      settleLaunch?.({ success: true, launchedCount: 1 })
    })
  })

  // The other half of the same mistake. While main's settle window runs the
  // lock is genuinely still the switch's, right up until the window runs out.
  // If that happens while `onRunningStateRefresh` is still pending, the next
  // launch takes a fresh lock and a boolean set once goes on claiming it (Codex
  // P2 on #864, second time). Ownership has to expire with the lock, not with
  // the switch.
  test('ownership expires with the settle window, not with the switch (#864)', async () => {
    // Only the settle timer is faked: every await below is a promise.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    getProfileSwitchDiffMock.mockResolvedValue(CLOSING_PLAN)

    let settleRefresh: (() => void) | undefined
    onRunningStateRefreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleRefresh = () => resolve()
        })
    )
    let settleLaunch: ((result: unknown) => void) | undefined
    launchProfileMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleLaunch = resolve
        })
    )

    await mountRow(true)
    await clickProfile('Race')

    const confirm = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Switch Profile')
    )
    await act(async () => {
      confirm!.click()
    })

    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).not.toHaveBeenCalled()

    // The window runs out while the refresh is still pending, and somebody
    // takes the freed lock.
    await act(async () => {
      vi.advanceTimersByTime(SETTLE_MS)
    })
    await launchFromOutsideTheRow()

    await act(async () => {
      settleRefresh?.()
    })

    expect(setActiveProfileMock).not.toHaveBeenCalled()

    await act(async () => {
      settleLaunch?.({ success: true, launchedCount: 1 })
    })
  })

  // The half that stops "refuse everything" from passing. Without it, deleting
  // the switch entirely would go green.
  //
  // Uses a launch for which main reports no settle window, because that is the
  // real path on which the lock clears immediately. Liveness after a window is
  // `useLaunchBlock`'s own contract and is covered there.
  test('the same switch goes through once the lock has cleared', async () => {
    launchProfileMock.mockResolvedValue({ success: true, launchedCount: 0 })

    await mountRow()
    await clickLaunch()

    await clickProfile('Race')

    expect(setActiveProfileMock).toHaveBeenCalledTimes(1)
  })
})

/**
 * #875: the renderer's copy of the settle window disagreed with main's. Main
 * arms the window after any attempted start, failed spawns included, while the
 * row armed its copy only when `launchedCount` was not zero. After a launch in
 * which every app failed, main refused for ten seconds while the row offered
 * everything, and a switch on a running row closed the leaving apps before
 * main refused to start the new ones. The row now holds the lock for exactly
 * the window main reports on the reply.
 */
describe("the row mirrors main's settle window (#875)", () => {
  test("a launch in which every app failed still holds the lock for main's window", async () => {
    launchProfileMock.mockResolvedValue({
      success: false,
      error: 'Failed to launch AssettoCorsa.exe: spawn EACCES',
      launchedCount: 0,
      failedCount: 1,
      settleRemainingMs: SETTLE_MS
    })

    await mountRow()
    await clickLaunch()

    await clickProfile('Race')

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(getProfileRuntimeConfigMock).not.toHaveBeenCalled()
    // Worded as main words its own refusal, with the seconds left.
    expect(notifyMock).toHaveBeenCalledWith('Launch is settling. Try again in 10s.', 'warn')
  })

  test('a second Launch is still refused while the window runs', async () => {
    launchProfileMock.mockResolvedValue({
      success: true,
      launchedCount: 1,
      settleRemainingMs: SETTLE_MS
    })

    await mountRow()
    await clickLaunch()
    expect(launchProfileMock).toHaveBeenCalledTimes(1)

    const blocked = container.querySelector<HTMLButtonElement>('button.launcher-play-btn')
    expect(blocked?.getAttribute('aria-disabled')).toBe('true')
    await act(async () => {
      blocked!.click()
    })

    expect(launchProfileMock).toHaveBeenCalledTimes(1)
  })

  test('the lock is released when the window main reported runs out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    launchProfileMock.mockResolvedValue({
      success: true,
      launchedCount: 1,
      settleRemainingMs: SETTLE_MS
    })

    await mountRow()
    await clickLaunch()

    await act(async () => {
      vi.advanceTimersByTime(SETTLE_MS)
    })
    await clickProfile('Race')

    expect(setActiveProfileMock).toHaveBeenCalledTimes(1)
  })
})

const ANOTHER = 'acc'

async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function warnings(): unknown[] {
  return notifyMock.mock.calls.filter(([, type]) => type === 'warn').map(([message]) => message)
}

/**
 * #875 decision 9, item 4 (2026-12-08, restated 2026-12-10): another game's
 * launch does not block a row with nothing running. Its switch is a bare save,
 * which main refuses only while its own game launches, so only its own game's
 * lock refuses it, launching or settling. A running row stays refused by any
 * lock: its switch takes the lock itself, and taking it from another game's
 * launch would hide that launch from every row.
 */
describe("another game's launch does not block a row with nothing running (#875)", () => {
  test('switches while another game launches', async () => {
    await mountRow()
    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })

    await clickProfile('Race')
    await settle()

    expect(warnings()).toEqual([])
    expect(setActiveProfileMock).toHaveBeenCalledWith('race')
  })

  test("switches during another game's settle window", async () => {
    await mountRow()
    await act(async () => {
      await lock!.run(ANOTHER, async () => ({ success: true, settleRemainingMs: SETTLE_MS }))
    })
    expect(lock!.read()).toMatchObject({ phase: 'settling', gameKey: ANOTHER })

    await clickProfile('Race')
    await settle()

    expect(warnings()).toEqual([])
    expect(setActiveProfileMock).toHaveBeenCalledWith('race')
  })

  test('a launch of another game that starts during the profile read does not stop the save', async () => {
    let settleProfileRead: ((value: unknown) => void) | undefined
    getProfileRuntimeConfigMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleProfileRead = resolve
        })
    )

    await mountRow()
    await clickProfile('Race')
    expect(setActiveProfileMock).not.toHaveBeenCalled()

    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })
    await act(async () => {
      settleProfileRead?.(PROFILE_SET)
    })
    await settle()

    expect(warnings()).toEqual([])
    expect(setActiveProfileMock).toHaveBeenCalledWith('race')
  })

  test("control: its own game's settle window still refuses it", async () => {
    await mountRow()
    await act(async () => {
      await lock!.run(GAME.key, async () => ({ success: true, settleRemainingMs: SETTLE_MS }))
    })

    await clickProfile('Race')
    await settle()

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual([
      expect.stringMatching(/^Launch is settling\. Try again in \d+s\.$/)
    ])
  })

  test("control: a running row stays refused, and the other game's lock stays its own", async () => {
    await mountRow(true)
    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })
    const before = lock!.read()

    await clickProfile('Race')
    await settle()

    expect(warnings()).toEqual(['Another game is launching. Try again when it finishes.'])
    expect(getProfileSwitchDiffMock).not.toHaveBeenCalled()
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(lock!.read()).toEqual(before)
  })

  // Break-it on #875: a running row's switch read its plan while the lock was
  // free, and another game launched in the meantime. Taking the lock then would
  // end that game's settle window and stamp main's refusal with this game's
  // key, so the other row would switch as if idle during its own window.
  test("a running row does not take another game's lock that began while it read the plan", async () => {
    let settleDiff: ((value: unknown) => void) | undefined
    getProfileSwitchDiffMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleDiff = resolve
        })
    )

    await mountRow(true)
    await clickProfile('Race')
    await settle()
    expect(getProfileSwitchDiffMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await lock!.run(ANOTHER, async () => ({ success: true, settleRemainingMs: SETTLE_MS }))
    })
    const before = lock!.read()
    // Starts an app and closes none, so without the guard it goes to main.
    await act(async () => {
      settleDiff?.(switchPlan({ start: ['Crew Chief'] }))
    })
    await settle()

    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(lock!.read()).toEqual(before)
    expect(warnings()).toEqual([
      expect.stringMatching(/^Launch is settling\. Try again in \d+s\.$/)
    ])
  })

  test("a running row's empty-diff switch is still refused by another game's launch that began meanwhile", async () => {
    let settleDiff: ((value: unknown) => void) | undefined
    getProfileSwitchDiffMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleDiff = resolve
        })
    )

    await mountRow(true)
    await clickProfile('Race')
    await settle()

    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })
    await act(async () => {
      settleDiff?.(switchPlan())
    })
    await settle()

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual(['Another game is launching. Try again when it finishes.'])
  })

  test('a switch keeps the path it took: a bare save stays one if the row starts running', async () => {
    let settleProfileRead: ((value: unknown) => void) | undefined
    getProfileRuntimeConfigMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleProfileRead = resolve
        })
    )

    await mountRow()
    await clickProfile('Race')
    await settle()

    // The row starts running and another game launches before the read lands.
    await act(async () => {
      root!.render(<Harness isRunning={true} />)
    })
    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })
    await act(async () => {
      settleProfileRead?.(PROFILE_SET)
    })
    await settle()

    expect(getProfileSwitchDiffMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual([])
    expect(setActiveProfileMock).toHaveBeenCalledWith('race')
  })

  test("control: a running row stays refused during another game's settle window", async () => {
    await mountRow(true)
    await act(async () => {
      await lock!.run(ANOTHER, async () => ({ success: true, settleRemainingMs: SETTLE_MS }))
    })

    await clickProfile('Race')
    await settle()

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual([
      expect.stringMatching(/^Launch is settling\. Try again in \d+s\.$/)
    ])
  })
})

/**
 * #1166: a running switch whose apps main already moved is not stopped at its
 * commit by another game's launch. What is left of it then is the id commit,
 * which main refuses only while THIS game launches, and which cancels only
 * this game's own controller and handoffs (configProfileSwitchHandoff.test.ts
 * pins that side). Refusing it used to leave the new profile's apps running
 * under the old profile's name.
 *
 * The switch below reports no settle window, so it hands its lock back at once
 * and another game's Launch is live while the refresh is still pending: the
 * real path on which the other launch can begin in that gap.
 */
describe("a switch whose apps moved commits past another game's launch (#1166)", () => {
  async function confirmSwitchParkedOnRefresh(closed = ['SimHub']): Promise<() => void> {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed,
      launchedCount: 0
    })
    let settleRefresh: (() => void) | undefined
    onRunningStateRefreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleRefresh = () => resolve()
        })
    )

    await mountRow(true)
    await clickProfile('Race')
    const confirm = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Switch Profile')
    )
    await act(async () => {
      confirm!.click()
    })

    // Main has moved the apps, and the commit waits on the refresh.
    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(lock!.read().phase).toBe('idle')
    return () => settleRefresh?.()
  }

  test('another game launching during the refresh: the row ends on the new profile', async () => {
    const releaseRefresh = await confirmSwitchParkedOnRefresh()

    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })
    const otherLaunch = lock!.read()

    await act(async () => {
      releaseRefresh()
    })
    await settle()

    expect(setActiveProfileMock).toHaveBeenCalledTimes(1)
    expect(setActiveProfileMock).toHaveBeenCalledWith('race')
    expect(warnings()).toEqual([])
    expect(notifyMock).toHaveBeenLastCalledWith(
      'Switched to Race. Closed SimHub.',
      'success',
      expect.any(Number)
    )
    // The other game's launch is untouched: its lock is the same run, and the
    // switch sent nothing else to main.
    expect(lock!.read()).toEqual(otherLaunch)
    expect(switchProfileAppsMock).toHaveBeenCalledTimes(1)
    expect(launchProfileMock).not.toHaveBeenCalled()
  })

  test("another game's settle window starting during the refresh does not stop it either", async () => {
    const releaseRefresh = await confirmSwitchParkedOnRefresh()

    await act(async () => {
      await lock!.run(ANOTHER, async () => ({ success: true, settleRemainingMs: SETTLE_MS }))
    })
    const otherWindow = lock!.read()
    expect(otherWindow).toMatchObject({ phase: 'settling', gameKey: ANOTHER })

    await act(async () => {
      releaseRefresh()
    })
    await settle()

    expect(setActiveProfileMock).toHaveBeenCalledWith('race')
    expect(warnings()).toEqual([])
    expect(lock!.read()).toEqual(otherWindow)
  })

  // The refusals this does not relax. This game's own launch beginning in the
  // same gap is pinned by "a switch that started nothing stops claiming the
  // lock it released (#864)" above, and a running switch that moved nothing by
  // "a running row's empty-diff switch is still refused..." (#875). This one is
  // this game's own settle window, which the bare-save rule also refuses.
  test("control: this game's own settle window beginning in the refresh still refuses", async () => {
    const releaseRefresh = await confirmSwitchParkedOnRefresh()

    await act(async () => {
      await lock!.run(GAME.key, async () => ({ success: true, settleRemainingMs: SETTLE_MS }))
    })

    await act(async () => {
      releaseRefresh()
    })
    await settle()

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual([
      expect.stringMatching(/^Launch is settling\. Try again in \d+s\.$/)
    ])
  })

  // CodeRabbit on #1171: main can run the switch and move nothing. The app it
  // was to close exited on its own after the dialog, the destination starts
  // nothing, and no prompt was cancelled, so the reply is a success with
  // nothing closed or started. That switch keeps the running row's rule like an
  // empty diff: refusing it leaves nothing half done.
  test("control: a switch through main that moved nothing is still refused by another game's launch", async () => {
    const releaseRefresh = await confirmSwitchParkedOnRefresh([])

    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })

    await act(async () => {
      releaseRefresh()
    })
    await settle()

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual(['Another game is launching. Try again when it finishes.'])
  })
})

/**
 * #987 criterion 3: main holds a switch from its close phase until the row's
 * commit, and the claim rides on `switch-profile-apps`' reply. `set-active-profile`
 * releases it in main, whatever it answers. Every other way out of the switch
 * must give it back, or main holds the game (no adoption, #840, and later no
 * watcher start) until the 60 s backstop runs out.
 *
 * These fit around #1166's late check, they do not change it: the refusal is
 * the same, and only the claim's release is added on the way out.
 */
describe('the row gives back the switch claim on every exit that does not commit (#987)', () => {
  const CLAIM = 'switch-claim-1'

  async function confirmClosingSwitch(): Promise<void> {
    await mountRow(true)
    await clickProfile('Race')
    const confirm = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Switch Profile')
    )
    await act(async () => {
      confirm!.click()
    })
    await settle()
  }

  beforeEach(() => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan({ close: ['SimHub'] }))
  })

  // A switch main ran that moved nothing keeps the running row's rule, so
  // another game's launch beginning during the refresh refuses it (#1166's
  // control). Refused here, after main handed the claim over.
  test('a late refusal releases the switch claim', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: [],
      launchedCount: 0,
      switchClaim: CLAIM
    })
    let settleRefresh: (() => void) | undefined
    onRunningStateRefreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleRefresh = () => resolve()
        })
    )
    await confirmClosingSwitch()
    expect(releaseProfileSwitchMock).not.toHaveBeenCalled()

    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })
    await act(async () => {
      settleRefresh?.()
    })
    await settle()

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual(['Another game is launching. Try again when it finishes.'])
    expect(releaseProfileSwitchMock).toHaveBeenCalledTimes(1)
    expect(releaseProfileSwitchMock).toHaveBeenCalledWith(GAME.key, CLAIM)
  })

  // Relaunch missing apps starts the STORED profile's missing entries, and
  // until the commit the store names the profile being left. A switch that
  // only closed apps arms no settle window, so between its reply and its
  // commit the lock is free: Relaunch then restarted the apps the switch had
  // just closed, and a commit landing while it ran was refused (launch-active),
  // leaving a half switch. The row's own switch now turns it away.
  test('Relaunch missing apps does nothing between the switch and its commit', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['SimHub'],
      launchedCount: 0,
      switchClaim: CLAIM
    })
    let settleRefresh: (() => void) | undefined
    onRunningStateRefreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleRefresh = () => resolve()
        })
    )
    await confirmClosingSwitch()
    expect(lock!.read()).toMatchObject({ phase: 'idle' })

    const relaunch = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Relaunch missing apps for ${GAME.name}"]`
    )
    expect(relaunch).not.toBeNull()
    await act(async () => {
      relaunch!.click()
    })
    await act(async () => {
      settleRefresh?.()
    })
    await settle()

    expect(relaunchMissingProfileMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).toHaveBeenCalledWith('race', CLAIM)
  })

  // Same window, plain Launch (Astra on #1176): it would start the profile the
  // store still names, the one being left. Main refuses it too, while the claim
  // holds the game; this is the row not asking.
  test('Launch does nothing between the switch and its commit', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['SimHub'],
      launchedCount: 0,
      switchClaim: CLAIM
    })
    let settleRefresh: (() => void) | undefined
    onRunningStateRefreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleRefresh = () => resolve()
        })
    )
    await confirmClosingSwitch()
    expect(lock!.read()).toMatchObject({ phase: 'idle' })

    await clickLaunch()
    await act(async () => {
      settleRefresh?.()
    })
    await settle()

    expect(launchProfileMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).toHaveBeenCalledWith('race', CLAIM)
  })

  // Close Apps during the switch: nothing commits, so the claim goes back.
  test('a cancelled switch releases the switch claim', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: false,
      cancelled: true,
      closePhaseRan: true,
      message: 'Launch cancelled: closed apps instead.',
      launchedCount: 0,
      switchClaim: CLAIM
    })

    await confirmClosingSwitch()

    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(releaseProfileSwitchMock).toHaveBeenCalledTimes(1)
    expect(releaseProfileSwitchMock).toHaveBeenCalledWith(GAME.key, CLAIM)
  })

  test('a thrown error after the switch replied releases the switch claim', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['SimHub'],
      launchedCount: 0,
      switchClaim: CLAIM
    })
    onRunningStateRefreshMock.mockRejectedValue(new Error('refresh failed'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    await confirmClosingSwitch()

    expect(notifyMock).toHaveBeenCalledWith('Failed to switch profile', 'error')
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(releaseProfileSwitchMock).toHaveBeenCalledWith(GAME.key, CLAIM)
    consoleError.mockRestore()
  })

  // The commit itself failing in transit: main may never have run it, so the
  // row cannot know the claim went, and gives it back. A release main has
  // already done is a no-op there.
  test('a commit that throws releases the switch claim', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['SimHub'],
      launchedCount: 0,
      switchClaim: CLAIM
    })
    setActiveProfileMock.mockRejectedValue(new Error('ipc gone'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    await confirmClosingSwitch()

    expect(releaseProfileSwitchMock).toHaveBeenCalledWith(GAME.key, CLAIM)
    consoleError.mockRestore()
  })

  // The commit carries the claim, and main ends it when it answers, either way,
  // so the row sends nothing more.
  test.each([
    ['commits', { success: true, profileSet: PROFILE_SET }],
    [
      'is refused by main',
      {
        success: false,
        reason: 'launch-active',
        error: 'Still launching.',
        profileSet: PROFILE_SET
      }
    ]
  ])('a commit main answers leaves the release to main (it %s)', async (_label, reply) => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['SimHub'],
      launchedCount: 0,
      switchClaim: CLAIM
    })
    setActiveProfileMock.mockResolvedValue(reply)

    await confirmClosingSwitch()

    // With its own claim, so main ends that one and no newer switch's
    // (CodeRabbit on #1176).
    expect(setActiveProfileMock).toHaveBeenCalledWith('race', CLAIM)
    expect(releaseProfileSwitchMock).not.toHaveBeenCalled()
  })

  // A commit main refuses because it is not the game's current switch (#840)
  // says main's sentence, the same way a refusal during a launch does, and
  // never "Switched to".
  test('a commit main refuses as superseded says why', async () => {
    switchProfileAppsMock.mockResolvedValue({
      success: true,
      closePhaseRan: true,
      closed: ['SimHub'],
      launchedCount: 0,
      switchClaim: CLAIM
    })
    setActiveProfileMock.mockResolvedValue({
      success: false,
      reason: 'switch-superseded',
      error: 'Another profile switch of this game is running.',
      profileSet: PROFILE_SET
    })

    await confirmClosingSwitch()

    expect(notifyMock).toHaveBeenCalledWith(
      'Another profile switch of this game is running.',
      'warn'
    )
    expect(notifyMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Switched to'),
      expect.anything(),
      expect.anything()
    )
  })

  // Measured for the handoff's NOT VERIFIED item: an empty diff never calls
  // `switch-profile-apps`, so it never claims, and #864's late refusal still
  // guards it. On a running row whose plan is empty, and on a row with nothing
  // running, which never asks main for a plan at all.
  test('an empty-diff switch never claims and keeps its late refusal', async () => {
    getProfileSwitchDiffMock.mockResolvedValue(switchPlan())
    let settleRefresh: (() => void) | undefined
    onRunningStateRefreshMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleRefresh = () => resolve()
        })
    )
    await mountRow(true)
    await clickProfile('Race')
    await settle()

    await act(async () => {
      void lock!.run(ANOTHER, () => new Promise(() => {}))
    })
    await act(async () => {
      settleRefresh?.()
    })
    await settle()

    expect(getProfileSwitchDiffMock).toHaveBeenCalledTimes(1)
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).not.toHaveBeenCalled()
    expect(warnings()).toEqual(['Another game is launching. Try again when it finishes.'])
    expect(releaseProfileSwitchMock).not.toHaveBeenCalled()
  })

  test('a switch on a row with nothing running never reaches main and never claims', async () => {
    await mountRow(false)
    await clickProfile('Race')
    await settle()

    expect(getProfileSwitchDiffMock).not.toHaveBeenCalled()
    expect(switchProfileAppsMock).not.toHaveBeenCalled()
    expect(setActiveProfileMock).toHaveBeenCalledWith('race')
    expect(releaseProfileSwitchMock).not.toHaveBeenCalled()
  })
})
