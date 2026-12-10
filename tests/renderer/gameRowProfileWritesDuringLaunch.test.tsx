/**
 * #843 and #1130: profile writes on a game row while a launch or a switch runs.
 *
 * Real GameRow, real useGameProfile, real ProfileEditor, real ConfirmDialog,
 * real AppDirtyProvider and real useLaunchBlock. The store is a fake main
 * process with one macrotask per invoke, and it models the two writes the way
 * main does them: `saveProfile` replaces the game's set, `setActiveProfile`
 * changes only its `activeProfileId` and replies with the set as stored. Either
 * can be told to refuse the way main refuses a departure while the game
 * launches, which is how a reset renderer lock meets main's own check.
 *
 * `switchProfileApps` is held open, the way main holds it for the kill phase
 * and `launchDelayMs` per started app, so a test can write in that window.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const h = vi.hoisted(() => {
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const REFUSAL = 'The game is still launching, so its profile cannot change yet.'
  type StoredSet = { activeProfileId: string; profiles: Array<{ id: string }> }
  const fake = { profiles: {} as Record<string, unknown>, refuse: false }
  const tick = <T,>(fn: () => T): Promise<T> =>
    new Promise((resolve) => setTimeout(() => resolve(fn()), 0))
  const SETTINGS = {
    appPaths: { simhub: 'C:/Tools/SimHub.exe', crewchief: 'C:/Tools/CrewChief.exe' },
    appNames: {},
    customSlots: 1,
    utilityIcons: {}
  }
  let resolveSwitch: ((reply: unknown) => void) | null = null
  const switchProfileApps = vi.fn(
    () =>
      new Promise((resolve) => {
        resolveSwitch = resolve
      })
  )
  return {
    clone,
    fake,
    REFUSAL,
    SETTINGS,
    notify: vi.fn(),
    switchProfileApps,
    finishSwitch: (reply: unknown) => resolveSwitch?.(reply),
    store: {
      getSettings: () => tick(() => clone(SETTINGS)),
      getProfiles: () => tick(() => clone(fake.profiles)),
      saveProfile: (gameKey: string, set: unknown) =>
        tick(() => {
          if (fake.refuse) return { success: false, reason: 'launch-active', error: REFUSAL }
          fake.profiles[gameKey] = clone(set)
          return { success: true }
        }),
      setActiveProfile: (gameKey: string, profileId: string) =>
        tick(() => {
          const stored = fake.profiles[gameKey] as StoredSet
          if (!stored.profiles.some((profile) => profile.id === profileId)) {
            return { success: false, reason: 'profile-missing', profileSet: clone(stored) }
          }
          if (fake.refuse) {
            return {
              success: false,
              reason: 'launch-active',
              error: REFUSAL,
              profileSet: clone(stored)
            }
          }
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
  launchProfile: vi.fn(),
  killLaunchedApps: vi.fn(),
  relaunchMissingProfile: vi.fn(),
  // A switch that closes an app, so it asks (#879).
  getProfileSwitchDiff: vi.fn(async () => ({
    close: [{ id: 'id:SimHub', name: 'SimHub' }],
    cancelPrompts: [],
    start: [{ id: 'id:Crew Chief', name: 'Crew Chief' }]
  })),
  switchProfileApps: (...args: unknown[]) => h.switchProfileApps(...(args as [])),
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn()
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: h.notify, announce: vi.fn() }),
  NotifyProvider: ({ children }: { children: React.ReactNode }) => children
}))

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => h.SETTINGS
}))

// Open, so the menu items are in the DOM (same stand-in as
// gameRowSwitchDuringLaunch.test.tsx).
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
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'
import { useLaunchBlock, type LaunchLockHandle } from '../../src/renderer/src/hooks/useLaunchBlock'
import type { Game } from '../../src/renderer/src/lib/config'

const GAME: Game = { key: 'ac', name: 'Assetto Corsa', icon: 'assets/ac.png' }

type Stored = {
  activeProfileId: string
  profiles: Array<{ id: string; name: string; utilities: Array<{ id: string; enabled: boolean }> }>
}
const stored = (): Stored => h.clone(h.fake.profiles.ac as Stored)
const summary = () => {
  const s = stored()
  return { active: s.activeProfileId, profiles: s.profiles.map((p) => `${p.id}:${p.name}`) }
}

let lock: LaunchLockHandle | null = null

// GameList's wiring: one open editor, toggled by the gear.
function Harness({ isRunning }: { isRunning: boolean }) {
  const { getRowLaunchState, launchLock } = useLaunchBlock()
  lock = launchLock
  const [active, setActive] = useState(false)
  return (
    <AppDirtyProvider>
      <GameRow
        game={GAME}
        isActive={active}
        isRunning={isRunning}
        isGameRunning={isRunning}
        runningAppIcons={[]}
        hasClosableApps={false}
        gamePathMissing={false}
        isDimmed={false}
        launchState={getRowLaunchState(GAME.key)}
        launchLock={launchLock}
        onRunningStateRefresh={async () => {}}
        onToggleEditor={() => setActive((a) => !a)}
        onCloseEditor={() => setActive(false)}
        cacheInitialized={true}
      />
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

const byText = (text: string) =>
  Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === text)
const menuItem = (name: string) =>
  Array.from(document.body.querySelectorAll('button[role="menuitemradio"]')).find(
    (b) => b.textContent?.trim() === name
  )
const menuNames = () =>
  Array.from(document.body.querySelectorAll('button[role="menuitemradio"]')).map((b) =>
    b.textContent?.trim()
  )
const checkedName = () =>
  document.body
    .querySelector('button[role="menuitemradio"][aria-checked="true"]')
    ?.textContent?.trim()
const gear = () =>
  container.querySelector('button[aria-label="Profile settings for Assetto Corsa"]')
const closeGear = () =>
  container.querySelector('button[aria-label="Close profile settings for Assetto Corsa"]')
const editor = () => container.querySelector('#profile-editor-ac')
const deleteDialog = () =>
  Array.from(document.body.querySelectorAll('[role="dialog"], [role="alertdialog"]')).find((d) =>
    d.textContent?.includes('Delete Profile')
  )
const toasts = () => h.notify.mock.calls.map(([message, type]) => ({ message, type }))

async function typeName(value: string) {
  const input = container.querySelector<HTMLInputElement>('#profile-editor-ac input')
  expect(input).toBeTruthy()
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle(3)
}

async function startConfirmedSwitchToRace() {
  await click(menuItem('Race'))
  expect(h.switchProfileApps).not.toHaveBeenCalled() // confirm dialog is up
  await click(byText('Switch Profile'))
  expect(h.switchProfileApps).toHaveBeenCalledTimes(1) // in flight, held open
}

async function finishSwitch() {
  await act(async () => h.finishSwitch({ success: true }))
  await settle()
}

async function render(isRunning: boolean) {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness isRunning={isRunning} />)
  })
  await settle()
}

beforeEach(() => {
  vi.clearAllMocks()
  h.fake.refuse = false
  h.fake.profiles = {
    ac: {
      activeProfileId: 'default',
      profiles: [
        { id: 'default', name: 'Default', utilities: [{ id: 'simhub', enabled: true }] },
        { id: 'race', name: 'Race', utilities: [{ id: 'crewchief', enabled: true }] },
        { id: 'wet', name: 'Wet', utilities: [{ id: 'simhub', enabled: true }] }
      ]
    }
  }
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  lock = null
  container.remove()
  document.body.innerHTML = ''
})

describe('#1130: a running-row switch keeps what was saved while it ran', () => {
  beforeEach(() => render(true))

  // In the app the editor is read-only while its row switches (#924), and
  // jsdom does not enforce `inert`, so this is now a stand-in for any write
  // that lands in that window. What it pins is #1130's: the commit sends only
  // the id, and does not write back the set it read before the switch.
  test('an editor rename saved during the switch survives it, and the dropdown shows it', async () => {
    await startConfirmedSwitchToRace()
    await click(gear())
    await typeName('Default tuned')
    await click(container.querySelector('button[aria-label^="Save Profile"]'))

    await finishSwitch()

    expect(summary()).toEqual({
      active: 'race',
      profiles: ['default:Default tuned', 'race:Race', 'wet:Wet']
    })
    expect(menuNames()).toEqual(['Default tuned', 'Race', 'Wet'])
    expect(checkedName()).toBe('Race')
  })

  test('a profile deleted in the store during the switch stays deleted', async () => {
    await startConfirmedSwitchToRace()
    const withoutWet = stored()
    withoutWet.profiles = withoutWet.profiles.filter((p) => p.id !== 'wet')
    h.fake.profiles.ac = withoutWet

    await finishSwitch()

    expect(summary()).toEqual({ active: 'race', profiles: ['default:Default', 'race:Race'] })
    expect(menuNames()).toEqual(['Default', 'Race'])
  })

  // What a Settings save after a custom-slot removal writes: the same game, its
  // utility ids renumbered. Undoing it would point the profile at another app.
  test('a slot shift written during the switch survives it', async () => {
    await startConfirmedSwitchToRace()
    const shifted = stored()
    shifted.profiles[0].utilities = [{ id: 'customapp1', enabled: true }]
    h.fake.profiles.ac = shifted

    await finishSwitch()

    expect(stored().profiles[0].utilities).toEqual([{ id: 'customapp1', enabled: true }])
    expect(stored().activeProfileId).toBe('race')
  })

  // The toast describes the profile the row now shows, so it reads the
  // destination from the committed set, not from the copy read before the
  // switch (CodeRabbit on #1132).
  test('the "Switched to" toast names the destination as committed', async () => {
    await startConfirmedSwitchToRace()
    const renamed = stored()
    renamed.profiles[1].name = 'Race wet'
    h.fake.profiles.ac = renamed

    await finishSwitch()

    expect(checkedName()).toBe('Race wet')
    expect(toasts()).toEqual([{ message: 'Switched to Race wet', type: 'success' }])
  })

  test('game arguments the destination gained during the switch get the next-launch note', async () => {
    await startConfirmedSwitchToRace()
    const withArgs = stored()
    Object.assign(withArgs.profiles[1], { gameArgs: '+XR' })
    h.fake.profiles.ac = withArgs

    await finishSwitch()

    expect(toasts()).toEqual([
      {
        message: 'Switched to Race. New game arguments apply the next time Assetto Corsa launches.',
        type: 'success'
      }
    ])
  })

  test('a switch whose target was deleted during it leaves the store alone and says so', async () => {
    await startConfirmedSwitchToRace()
    const withoutRace = stored()
    withoutRace.profiles = withoutRace.profiles.filter((p) => p.id !== 'race')
    h.fake.profiles.ac = withoutRace

    await finishSwitch()

    expect(summary()).toEqual({ active: 'default', profiles: ['default:Default', 'wet:Wet'] })
    expect(menuNames()).toEqual(['Default', 'Wet'])
    expect(toasts()).toContainEqual({ message: expect.stringContaining('Race'), type: 'warn' })
    expect(toasts().some(({ message }) => /Switched to/.test(String(message)))).toBe(false)
  })

  test('control: an edit made after the switch finishes is kept', async () => {
    await startConfirmedSwitchToRace()
    await finishSwitch()
    await click(gear())
    await typeName('Race tuned')
    await click(container.querySelector('button[aria-label^="Save Profile"]'))

    expect(summary()).toEqual({
      active: 'race',
      profiles: ['default:Default', 'race:Race tuned', 'wet:Wet']
    })
  })
})

// Deleting the active profile makes another one active, so it is a switch, and
// the editor refuses it under the row switch's own condition (#875 decision 9):
// on a row with nothing running, this game launching or settling; another
// game's lock only on a running row (item 4). Before the confirmation, so the
// user is not asked about something that is going to be refused, and with the
// sentence the row switch would show.
describe('#843: the editor refuses a delete while its own launch lock is held', () => {
  beforeEach(() => render(false))

  async function expectDeleteRefused(reason: string | RegExp) {
    await click(gear())
    await click(container.querySelector('button[aria-label="Delete profile"]'))

    expect(deleteDialog()).toBeUndefined()
    expect(editor()).toBeTruthy()
    expect(summary().profiles).toEqual(['default:Default', 'race:Race', 'wet:Wet'])
    const refusal = toasts().find(({ type }) => type === 'warn')
    expect(refusal?.message).toMatch(/^Default was not deleted\. /)
    expect(refusal?.message).toMatch(reason)
  }

  test('while this game launches', async () => {
    void lock!.run(GAME.key, () => new Promise(() => {}))
    await settle(2)
    await expectDeleteRefused('Assetto Corsa is still launching. Try again when it finishes.')
  })

  test("during this game's settle window", async () => {
    await act(async () => {
      await lock!.run(GAME.key, async () => ({ settleRemainingMs: 8000 }))
    })
    await settle(2)
    await expectDeleteRefused(/Launch is settling\. Try again in \ds\./)
  })

  // #875 decision 9, item 4: with nothing running, a delete is a bare save
  // like the row's switch, which main refuses only while this game launches.
  // Another game's launch used to refuse it here.
  test('not while another game launches: the confirmation opens', async () => {
    void lock!.run('acc', () => new Promise(() => {}))
    await settle(2)
    await click(gear())
    await click(container.querySelector('button[aria-label="Delete profile"]'))
    expect(deleteDialog()).toBeTruthy()
    expect(toasts()).toEqual([])
  })

  test("not during another game's settle window: the confirmation opens", async () => {
    await act(async () => {
      await lock!.run('acc', async () => ({ settleRemainingMs: 8000 }))
    })
    await settle(2)
    await click(gear())
    await click(container.querySelector('button[aria-label="Delete profile"]'))
    expect(deleteDialog()).toBeTruthy()
    expect(toasts()).toEqual([])
  })

  test('control: with the lock idle the confirmation opens', async () => {
    await click(gear())
    await click(container.querySelector('button[aria-label="Delete profile"]'))
    expect(deleteDialog()).toBeTruthy()
  })
})

// Main refuses a departure while the game launches even when the renderer's
// lock says idle, because that lock is renderer state a reload or a list
// remount resets. Each caller then has to say the write did not happen, and
// must not carry on as if it had.
describe('#843: a write main refuses is not reported as done', () => {
  beforeEach(() => render(false))

  test('a refused editor Save warns, shows no saved toast and keeps the editor open', async () => {
    await click(gear())
    await typeName('Default tuned')
    h.fake.refuse = true
    await click(container.querySelector('button[aria-label^="Save Profile"]'))

    expect(summary().profiles).toEqual(['default:Default', 'race:Race', 'wet:Wet'])
    expect(editor()).toBeTruthy()
    expect(toasts()).toEqual([
      { message: `Default tuned was not saved. ${h.REFUSAL}`, type: 'warn' }
    ])
  })

  test('a refused editor Delete closes the confirmation, warns and keeps the editor open', async () => {
    await click(gear())
    await click(container.querySelector('button[aria-label="Delete profile"]'))
    h.fake.refuse = true
    await click(byText('Delete Profile'))

    expect(deleteDialog()).toBeUndefined()
    expect(editor()).toBeTruthy()
    expect(summary().profiles).toEqual(['default:Default', 'race:Race', 'wet:Wet'])
    expect(toasts()).toEqual([{ message: `Default was not deleted. ${h.REFUSAL}`, type: 'warn' }])
  })

  // A "+" profile is a copy of the active one, so main has no reason to refuse
  // it, unless a switch landed between the read the copy came from and the
  // write (the review bot on #1132). Then nothing was created or discarded.
  test('a refused "+" create warns and creates nothing', async () => {
    await click(gear())
    h.fake.refuse = true
    await click(container.querySelector('button[aria-label="New profile"]'))

    expect(toasts()).toEqual([{ message: h.REFUSAL, type: 'warn' }])
    expect(summary()).toEqual({
      active: 'default',
      profiles: ['default:Default', 'race:Race', 'wet:Wet']
    })
    expect(menuNames()).toEqual(['Default', 'Race', 'Wet'])
  })

  test('a refused discard of a pending "+" profile keeps it and says so', async () => {
    await click(gear())
    await click(container.querySelector('button[aria-label="New profile"]'))
    const created = stored()
    expect(created.profiles.map((p) => p.name)).toContain('New Profile')
    h.notify.mockClear()

    h.fake.refuse = true
    await click(closeGear())
    // A "+" profile is unsaved work since #980, so closing asks first.
    await click(byText('Discard'))

    expect(toasts()).toEqual([{ message: `New Profile was kept. ${h.REFUSAL}`, type: 'warn' }])
    expect(stored()).toEqual(created)
  })

  test('a refused switch warns, shows no "Switched to" and keeps the pending "+" profile pending', async () => {
    await click(gear())
    await click(container.querySelector('button[aria-label="New profile"]'))
    expect(stored().profiles.map((p) => p.name)).toContain('New Profile')
    h.notify.mockClear()

    h.fake.refuse = true
    await click(menuItem('Race'))

    expect(toasts()).toEqual([{ message: h.REFUSAL, type: 'warn' }])
    expect(checkedName()).toBe('New Profile')
    expect(stored().activeProfileId).not.toBe('race')

    // Still a discard-on-close candidate: closing the editor removes it.
    h.fake.refuse = false
    await click(closeGear())
    await click(byText('Discard'))
    expect(summary()).toEqual({
      active: 'default',
      profiles: ['default:Default', 'race:Race', 'wet:Wet']
    })
  })
})

// The menu is drawn from the set as it was read last; the switch reads the
// store again before doing anything (CodeRabbit on #1132).
describe('a switch to a profile deleted after the menu was drawn', () => {
  beforeEach(() => render(false))

  test('changes nothing and says so', async () => {
    const withoutWet = stored()
    withoutWet.profiles = withoutWet.profiles.filter((p) => p.id !== 'wet')
    h.fake.profiles.ac = withoutWet

    await click(menuItem('Wet'))

    expect(toasts()).toEqual([{ message: 'Wet no longer exists.', type: 'warn' }])
    expect(summary()).toEqual({ active: 'default', profiles: ['default:Default', 'race:Race'] })
  })
})

// The running row keeps the whole lock: its switch takes the lock itself
// (#875 decision 9, item 4 covers only a row with nothing running).
describe('#843: on a running row another game still refuses a delete', () => {
  beforeEach(() => render(true))

  test('while another game launches', async () => {
    void lock!.run('acc', () => new Promise(() => {}))
    await settle(2)
    await click(gear())
    await click(container.querySelector('button[aria-label="Delete profile"]'))

    expect(deleteDialog()).toBeUndefined()
    expect(summary().profiles).toEqual(['default:Default', 'race:Race', 'wet:Wet'])
    expect(toasts().find(({ type }) => type === 'warn')?.message).toBe(
      'Default was not deleted. Another game is launching. Try again when it finishes.'
    )
  })

  test("during another game's settle window", async () => {
    await act(async () => {
      await lock!.run('acc', async () => ({ settleRemainingMs: 8000 }))
    })
    await settle(2)
    await click(gear())
    await click(container.querySelector('button[aria-label="Delete profile"]'))

    expect(deleteDialog()).toBeUndefined()
    expect(summary().profiles).toEqual(['default:Default', 'race:Race', 'wet:Wet'])
    expect(toasts().find(({ type }) => type === 'warn')?.message).toMatch(
      /^Default was not deleted\. Launch is settling\. Try again in \ds\.$/
    )
  })
})
