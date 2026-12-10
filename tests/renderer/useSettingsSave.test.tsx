/**
 * Characterization tests for the renderer settings-save path (#645, #669).
 *
 * `useSettingsSave.handleSave` is the flagged under-tested code the upcoming
 * share / non-destructive import-merge work will refactor. These tests pin its
 * observable contract BEFORE that change so a merge/overwrite regression can't
 * ship silently (cf. the 0.9.11 games-list-refresh data-loss regression). They
 * assert behavior, not internals:
 *
 *   1. Successful save persists the full expected settings shape via
 *      `persistSettings` AND, when Settings changed them, profiles via
 *      `saveProfiles` (#1100: an unchanged copy is not written); paths keep the
 *      empty-string sentinel while whitespace is trimmed, blank args are
 *      dropped, and `launchDelayMs` is normalized.
 *   2. The resetDirty baseline is rebuilt from the RETURNED persisted settings
 *      — not the live pre-trim renderer state — so on-disk truth is the
 *      baseline and mid-save edits stay visibly dirty. The baseline's four
 *      records are normalized one step further than that returned copy
 *      (#958): the empty-string sentinel a cleared field still carries
 *      through the write-back is dropped from the baseline too, matching
 *      what currentSettingsState's own memo does to the live comparison
 *      value.
 *   3. The save-race guard: a field edited while the IPC write is in flight is
 *      NOT clobbered by the stale pre-save persisted copy; untouched fields ARE
 *      pushed back.
 *   4. The error path surfaces a toast, returns false, never throws, and leaves
 *      no partial-state writes.
 *   5. (#669) When the main process reports dropped entries, the baseline uses
 *      the persisted (post-drop) settings, a warning naming what was not saved
 *      is shown, and the plain "Settings saved!" success toast is NOT shown.
 */

import { describe, expect, test, vi, beforeEach } from 'vitest'
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { useSettingsSave } from '../../src/renderer/src/components/settings/useSettingsSave'
import { createSettingsObjectVersions } from '../../src/renderer/src/components/settings/saveRace'

// Mocking the whole store module also sidesteps its module-eval reads of
// window.electronAPI (store.ts binds saveSettings/saveProfiles at import time).
const saveSettingsMock = vi.fn()
const saveProfilesMock = vi.fn()
vi.mock('../../src/renderer/src/lib/store', () => ({
  saveSettings: (...args: unknown[]) => saveSettingsMock(...args),
  saveProfiles: (...args: unknown[]) => saveProfilesMock(...args)
}))
// Same reason for lib/electron: the save refetches app icons after a
// successful write (#898), and getFileIcon is bound at import time too.
const getFileIconMock = vi.fn()
vi.mock('../../src/renderer/src/lib/electron', () => ({
  getFileIcon: (...args: unknown[]) => getFileIconMock(...args)
}))

const notifyMock = vi.fn()
const resetDirtyMock = vi.fn()
const setAppPathsMock = vi.fn()
const setAppNamesMock = vi.fn()
const setGamePathsMock = vi.fn()
const setAppArgsMock = vi.fn()
const setLaunchDelayMsMock = vi.fn()
const setAppIconsMock = vi.fn()
const setIconLoadErrorsMock = vi.fn()

// A valid Profiles value; passed through verbatim to saveProfiles.
const PROFILES = { iracing: { utilities: [] } }

// The live, PRE-TRIM renderer state. Whitespace on paths, a blank arg entry,
// and an out-of-range launch delay all exercise the save-time normalization.
// currentSettingsState mirrors these live values so the tests can prove the
// resetDirty baseline uses the SAVED (trimmed/normalized) copies instead.
function liveState() {
  return {
    appPaths: { simhub: '  C:/Tools/SimHub.exe  ', iracing: '' },
    appNames: { simhub: 'SimHub' },
    appArgs: { simhub: ' --foo ', blank: '   ' },
    profiles: PROFILES,
    gamePaths: { iracing: '  C:/Games/iRacingUI.exe  ' },
    customSlots: 2,
    accentPreset: 'teal',
    accentCustom: '',
    accentBgTint: false,
    themeMode: 'dark' as const,
    focusActiveTitle: true,
    launchDelayMs: 40000,
    startWithWindows: false,
    startMinimized: false,
    minimizeToTray: true,
    showTrayIcon: true,
    autoCheckUpdates: true,
    zoomFactor: 1
  }
}

// The persisted shape after save-time normalization: paths trimmed with the
// empty-string sentinel preserved (this is what gets SENT to the main
// process, and what the write-back pushes into live state, matching it),
// blank args dropped, launchDelayMs clamped 40000 -> 30000.
const SAVED_APP_PATHS = { simhub: 'C:/Tools/SimHub.exe', iracing: '' }
const SAVED_APP_ARGS = { simhub: '--foo' }
const SAVED_GAME_PATHS = { iracing: 'C:/Games/iRacingUI.exe' }
const NORMALIZED_DELAY = 30000

// The resetDirty BASELINE normalizes the record fields one step further than
// the write-back above (#958): dropEmptyEntries removes the empty-string
// sentinel too, since that is what currentSettingsState's own memo does to
// the live side of the same comparison. Without this extra drop here, a
// save that clears a field would leave the baseline holding `iracing: ''`
// forever while the live comparison value keeps dropping it, so isDirty
// would never clear again after a save touched an unconfigured field.
const SAVED_APP_PATHS_BASELINE = { simhub: 'C:/Tools/SimHub.exe' }

type SaveArgs = Parameters<typeof useSettingsSave>[0]

function buildArgs(overrides: Partial<SaveArgs> = {}): SaveArgs {
  const live = liveState()
  return {
    ...live,
    currentSettingsState: live,
    // The cases below predate #1100 and save a profiles copy Settings changed.
    profilesChanged: true,
    getBaseline: () => null,
    settingsObjectEditVersions: { current: createSettingsObjectVersions() },
    notify: notifyMock,
    resetDirty: resetDirtyMock,
    setAppPaths: setAppPathsMock,
    setAppNames: setAppNamesMock,
    setGamePaths: setGamePathsMock,
    setAppArgs: setAppArgsMock,
    setLaunchDelayMs: setLaunchDelayMsMock,
    appIcons: {},
    setAppIcons: setAppIconsMock,
    setIconLoadErrors: setIconLoadErrorsMock,
    onReadyHints: vi.fn(),
    // The synchronous mirror of the latest edited records (useSettingsState):
    // by default nothing was touched after the save started.
    latestSettingsObjects: {
      current: {
        appPaths: live.appPaths,
        appNames: live.appNames,
        appArgs: live.appArgs,
        gamePaths: live.gamePaths
      }
    },
    ...overrides
  }
}

// Applies every functional updater the hook handed to a setter, in order, to a
// starting value. The icon and error setters are called with updaters rather
// than values so a Browse landing mid-save is not overwritten.
function applyUpdaters<T>(mock: ReturnType<typeof vi.fn>, initial: T): T {
  return mock.mock.calls.reduce<T>((value, [updater]) => {
    return typeof updater === 'function' ? (updater as (prev: T) => T)(value) : (updater as T)
  }, initial)
}

function Probe({
  args,
  onCapture
}: {
  args: SaveArgs
  onCapture: (h: () => Promise<boolean>) => void
}) {
  const { handleSave } = useSettingsSave(args)
  // Capture in an effect, not during render — matches the other probe tests and
  // avoids a render-time side effect that can run more than once.
  useEffect(() => {
    onCapture(handleSave)
  }, [onCapture, handleSave])
  return null
}

async function renderSave(
  args: SaveArgs
): Promise<{ handleSave: () => Promise<boolean>; unmount: () => void }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  let handleSave: (() => Promise<boolean>) | null = null
  let root: Root | null = null

  await act(async () => {
    root = createRoot(container)
    root.render(<Probe args={args} onCapture={(h) => (handleSave = h)} />)
  })

  if (!handleSave) throw new Error('Probe did not capture handleSave')

  return {
    handleSave,
    unmount: () => {
      act(() => {
        root?.unmount()
      })
      container.remove()
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // Default stand-in for the main process: nothing is dropped, and the
  // "persisted" settings echoed back are exactly what was sent — matching a
  // sanitizer that accepts the whole patch unchanged.
  saveSettingsMock.mockImplementation((patch: Record<string, unknown>) =>
    Promise.resolve({ settings: patch, dropped: [] })
  )
  saveProfilesMock.mockResolvedValue(undefined)
  // No icon for anything unless a test says otherwise, so the refetch after a
  // save (#898) is inert in the cases that are not about it.
  getFileIconMock.mockResolvedValue(null)
})

describe('useSettingsSave (#645)', () => {
  test('successful save persists the trimmed/normalized shape and the profiles', async () => {
    const harness = await renderSave(buildArgs())
    try {
      let result: boolean | undefined
      await act(async () => {
        result = await harness.handleSave()
      })

      expect(result).toBe(true)

      // persistSettings gets the full settings shape: paths trimmed with the
      // empty sentinel preserved, blank args dropped, delay normalized. Names
      // (untracked here) flow through untouched, and profiles are NOT part of
      // this call.
      expect(saveSettingsMock).toHaveBeenCalledTimes(1)
      expect(saveSettingsMock).toHaveBeenCalledWith({
        appPaths: SAVED_APP_PATHS,
        appNames: { simhub: 'SimHub' },
        appArgs: SAVED_APP_ARGS,
        gamePaths: SAVED_GAME_PATHS,
        customSlots: 2,
        accentPreset: 'teal',
        accentCustom: '',
        accentBgTint: false,
        themeMode: 'dark',
        focusActiveTitle: true,
        launchDelayMs: NORMALIZED_DELAY,
        startMinimized: false,
        minimizeToTray: true,
        showTrayIcon: true,
        autoCheckUpdates: true,
        startWithWindows: false,
        zoomFactor: 1
      })

      // Profiles persist through their own channel, verbatim.
      expect(saveProfilesMock).toHaveBeenCalledTimes(1)
      expect(saveProfilesMock).toHaveBeenCalledWith(PROFILES)

      expect(notifyMock).toHaveBeenCalledWith('Settings saved!', 'success', 2500)
    } finally {
      harness.unmount()
    }
  })

  test('#1100: an unchanged profiles copy is not written, and the latest baseline keeps its own', async () => {
    // A profile save refreshed the baseline's profiles after this render.
    const refreshed = { iracing: { activeProfileId: 'p2', profiles: [] } }
    const harness = await renderSave(
      buildArgs({
        profilesChanged: false,
        getBaseline: () => ({ ...liveState(), profiles: refreshed })
      })
    )
    try {
      await act(async () => {
        expect(await harness.handleSave()).toBe(true)
      })

      expect(saveSettingsMock).toHaveBeenCalledTimes(1)
      expect(saveProfilesMock).not.toHaveBeenCalled()
      expect(resetDirtyMock.mock.calls[0][0].profiles).toEqual(refreshed)
    } finally {
      harness.unmount()
    }
  })

  test('no unrelated config is dropped: a mid-save-untouched field is pushed back trimmed', async () => {
    const harness = await renderSave(buildArgs())
    try {
      await act(async () => {
        await harness.handleSave()
      })

      // With no concurrent edit, every object field is written back into state
      // as its trimmed/normalized copy — no unrelated field is dropped.
      expect(setAppPathsMock).toHaveBeenCalledWith(SAVED_APP_PATHS)
      expect(setGamePathsMock).toHaveBeenCalledWith(SAVED_GAME_PATHS)
      expect(setAppArgsMock).toHaveBeenCalledWith(SAVED_APP_ARGS)
      expect(setLaunchDelayMsMock).toHaveBeenCalledWith(NORMALIZED_DELAY)
    } finally {
      harness.unmount()
    }
  })

  test('resetDirty baseline uses the SAVED objects and normalized delay, not the live pre-trim state', async () => {
    const harness = await renderSave(buildArgs())
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(resetDirtyMock).toHaveBeenCalledTimes(1)
      const baseline = resetDirtyMock.mock.calls[0][0]

      // The whole re-baseline snapshot: object records come from the SAVED
      // (trimmed) copies, further normalized the same way currentSettingsState
      // is (#958), launchDelayMs is normalized, and every other field is
      // carried over from currentSettingsState unchanged.
      expect(baseline).toEqual({
        appPaths: SAVED_APP_PATHS_BASELINE,
        appNames: { simhub: 'SimHub' },
        appArgs: SAVED_APP_ARGS,
        profiles: PROFILES,
        gamePaths: SAVED_GAME_PATHS,
        customSlots: 2,
        accentPreset: 'teal',
        accentCustom: '',
        accentBgTint: false,
        themeMode: 'dark',
        focusActiveTitle: true,
        launchDelayMs: NORMALIZED_DELAY,
        startWithWindows: false,
        startMinimized: false,
        minimizeToTray: true,
        showTrayIcon: true,
        autoCheckUpdates: true,
        zoomFactor: 1
      })

      // The point of the test: the baseline is what hit disk, NOT the live
      // untrimmed paths / un-normalized delay still sitting in renderer state.
      expect(baseline.appPaths).not.toEqual(liveState().appPaths)
      expect(baseline.launchDelayMs).not.toBe(liveState().launchDelayMs)
    } finally {
      harness.unmount()
    }
  })

  test('save-race guard: a field edited during the in-flight write is not clobbered; untouched fields are', async () => {
    // A controllable ref + a deferred persistSettings lets us inject a
    // concurrent edit into the exact window between snapshot and completion.
    const editVersions = { current: createSettingsObjectVersions() }
    let resolveSave: () => void = () => {}
    saveSettingsMock.mockImplementation(
      (patch: Record<string, unknown>) =>
        new Promise((resolve) => {
          resolveSave = () => resolve({ settings: patch, dropped: [] })
        })
    )

    const harness = await renderSave(buildArgs({ settingsObjectEditVersions: editVersions }))
    try {
      let savePromise: Promise<boolean> = Promise.resolve(false)
      await act(async () => {
        // Kicks off the save; the pre-await version snapshot is captured here
        // synchronously, then it parks on the deferred persistSettings.
        savePromise = harness.handleSave()
      })

      // The user edits appPaths while the IPC write is still in flight.
      editVersions.current.appPaths += 1

      let result: boolean | undefined
      await act(async () => {
        resolveSave()
        result = await savePromise
      })

      expect(result).toBe(true)

      // appPaths changed mid-save → the stale pre-save trimmed copy must NOT be
      // written back over the user's newer edit.
      expect(setAppPathsMock).not.toHaveBeenCalled()

      // gamePaths / appArgs were untouched → they ARE pushed back trimmed.
      expect(setGamePathsMock).toHaveBeenCalledWith(SAVED_GAME_PATHS)
      expect(setAppArgsMock).toHaveBeenCalledWith(SAVED_APP_ARGS)
      expect(setLaunchDelayMsMock).toHaveBeenCalledWith(NORMALIZED_DELAY)

      // The dirty baseline still records the SAVED appPaths (what is on disk),
      // so the concurrent edit stays visibly dirty and re-saveable.
      expect(resetDirtyMock).toHaveBeenCalledTimes(1)
      expect(resetDirtyMock.mock.calls[0][0].appPaths).toEqual(SAVED_APP_PATHS_BASELINE)
    } finally {
      harness.unmount()
    }
  })

  test('error path: a rejected persistSettings notifies, returns false, and writes no partial renderer state', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    saveSettingsMock.mockRejectedValue(new Error('disk write failed'))

    const harness = await renderSave(buildArgs())
    try {
      let result: boolean | undefined
      await act(async () => {
        // Must not throw — the rejection is caught inside handleSave.
        result = await harness.handleSave()
      })

      expect(result).toBe(false)
      expect(notifyMock).toHaveBeenCalledWith('Failed to save settings', 'error')

      // "No partial state" here means no partial RENDERER-state updates: none of
      // the write-back setters, the delay setter, or the dirty re-baseline run
      // when the persist fails. Persistence itself is NOT atomic — handleSave
      // fires persistSettings + saveProfiles in one Promise.all, so a failed
      // settings write does not stop the profiles write from being attempted.
      expect(saveProfilesMock).toHaveBeenCalledTimes(1)
      expect(setAppPathsMock).not.toHaveBeenCalled()
      expect(setGamePathsMock).not.toHaveBeenCalled()
      expect(setAppArgsMock).not.toHaveBeenCalled()
      expect(setLaunchDelayMsMock).not.toHaveBeenCalled()
      expect(resetDirtyMock).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
      consoleSpy.mockRestore()
    }
  })

  // #669: the main-process sanitizer rejects (rather than persists) an
  // invalid entry. This must never show a plain "Settings saved!" over data
  // that silently didn't make it to disk, and the renderer must re-baseline
  // from what the main process actually persisted, not its own pre-save copy.
  test('#669: a dropped entry surfaces a warning instead of "Settings saved!" and the baseline drops it too', async () => {
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) => {
      const sentAppPaths = patch.appPaths as Record<string, string>
      // Simulate the main process rejecting the simhub entry (e.g. a pasted
      // .bat path) — the persisted appPaths omits it entirely.
      const persistedAppPaths = Object.fromEntries(
        Object.entries(sentAppPaths).filter(([key]) => key !== 'simhub')
      )
      return Promise.resolve({
        settings: { ...patch, appPaths: persistedAppPaths },
        dropped: [{ field: 'appPaths', key: 'simhub', reason: 'not-an-exe' }]
      })
    })

    const harness = await renderSave(buildArgs())
    try {
      let result: boolean | undefined
      await act(async () => {
        result = await harness.handleSave()
      })

      expect(result).toBe(true)

      // No plain success toast when something was silently rejected.
      expect(notifyMock).not.toHaveBeenCalledWith('Settings saved!', 'success', 2500)
      // A clearly-worded warning names the affected field and why.
      expect(notifyMock).toHaveBeenCalledWith(expect.stringContaining('SimHub'), 'warn')
      expect(notifyMock).toHaveBeenCalledWith(expect.stringContaining('.exe'), 'warn')

      // The renderer's own appPaths state is corrected to match the persisted
      // truth — the rejected entry does not linger in the input as if saved.
      expect(setAppPathsMock).toHaveBeenCalledWith({ iracing: '' })

      // The dirty baseline reflects the persisted (post-drop) settings, not
      // the renderer's local (pre-drop) copy, further normalized the same way
      // currentSettingsState is (#958): the leftover iracing:'' sentinel is
      // dropped here too, since the live comparison value drops it as well.
      expect(resetDirtyMock).toHaveBeenCalledTimes(1)
      expect(resetDirtyMock.mock.calls[0][0].appPaths).toEqual({})
    } finally {
      harness.unmount()
    }
  })

  // A legitimately-named .exe rejected purely for the 300-char path cap must
  // say so — "must be an .exe path" would send the user chasing the wrong fix.
  test('#669: a too-long path drop reports the length cap, not the extension', async () => {
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) =>
      Promise.resolve({
        settings: { ...patch, gamePaths: { iracing: '' } },
        dropped: [{ field: 'gamePaths', key: 'iracing', reason: 'too-long' }]
      })
    )

    const harness = await renderSave(buildArgs())
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(notifyMock).toHaveBeenCalledWith(expect.stringContaining('path is too long'), 'warn')
      expect(notifyMock).not.toHaveBeenCalledWith(expect.stringContaining('.exe path'), 'warn')
    } finally {
      harness.unmount()
    }
  })

  // #861: arguments are also rejected for an invisible character, and saying
  // "too long" about a short value would send the user chasing the wrong fix.
  test('#861: an argument dropped for an invisible character says so, by slot name', async () => {
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) =>
      Promise.resolve({
        settings: { ...patch, appArgs: {} },
        dropped: [{ field: 'appArgs', key: 'simhub', reason: 'invalid-character' }]
      })
    )

    const harness = await renderSave(buildArgs())
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(notifyMock).toHaveBeenCalledWith(
        expect.stringContaining('SimHub (arguments contain an invisible character)'),
        'warn'
      )
      expect(notifyMock).not.toHaveBeenCalledWith(expect.stringContaining('too long'), 'warn')
    } finally {
      harness.unmount()
    }
  })

  // #711: appNames was the one tracked dictionary with no write-back. The
  // visible symptom was not the stale input but a permanently dirty panel: the
  // resetDirty baseline IS built from persistedSettings, so live state kept a
  // key the baseline lacked and useDirtyTracking re-derived isDirty back to
  // true straight after resetDirty cleared it, for the rest of the session.
  test('#711: a rejected name is written back so live state matches the baseline', async () => {
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) =>
      Promise.resolve({
        // The sanitizer omits the rejected key entirely.
        settings: { ...patch, appNames: {} },
        dropped: [{ field: 'appNames', key: 'simhub', reason: 'too-long' }]
      })
    )

    const harness = await renderSave(buildArgs())
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(setAppNamesMock).toHaveBeenCalledWith({})
      // Same record the baseline is built from: that agreement is the fix.
      expect(resetDirtyMock.mock.calls[0][0].appNames).toEqual({})
    } finally {
      harness.unmount()
    }
  })

  // The path users actually hit: clearing a name to get the default label back.
  // The sanitizer drops blank entries WITHOUT reporting them, so this reports
  // nothing dropped and shows a plain success toast. Deliberately a separate
  // test rather than a second assertion, because gating the write-back on
  // `saveResult.dropped.length > 0` is a plausible shortcut that the test above
  // passes and only this one catches.
  test('#711: a cleared name is written back even though nothing is reported dropped', async () => {
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) =>
      Promise.resolve({ settings: { ...patch, appNames: {} }, dropped: [] })
    )

    const harness = await renderSave(buildArgs({ appNames: { simhub: '   ' } }))
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(setAppNamesMock).toHaveBeenCalledWith({})
      expect(resetDirtyMock.mock.calls[0][0].appNames).toEqual({})
      // And the user is told it saved, because from their side it did.
      expect(notifyMock).toHaveBeenCalledWith('Settings saved!', 'success', 2500)
    } finally {
      harness.unmount()
    }
  })

  // The write-back must obey the same save-race guard as the other three, or it
  // would clobber a name typed while the IPC write was in flight.
  test('#711: a name edited during the save is not overwritten by the persisted copy', async () => {
    const versions = { current: createSettingsObjectVersions() }
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) => {
      // The user types while the write is in flight.
      versions.current.appNames += 1
      return Promise.resolve({ settings: { ...patch, appNames: {} }, dropped: [] })
    })

    const harness = await renderSave(buildArgs({ settingsObjectEditVersions: versions }))
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(setAppNamesMock).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })

  // Pins a caveat the #711 brief flagged as unenforced: the dropped-entry
  // warning is built from the PRE-SAVE appNames on purpose, so it can name the
  // value the user typed. "Tidying" it to persistedSettings.appNames alongside
  // the new write-back reads as consistent and silently degrades the warning to
  // the slot's default label, which tells the user nothing about what they lost.
  test('#711: the drop warning names the typed value, not the slot default', async () => {
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) =>
      Promise.resolve({
        settings: { ...patch, appNames: {} },
        dropped: [{ field: 'appNames', key: 'customapp1', reason: 'too-long' }]
      })
    )

    const harness = await renderSave(buildArgs({ appNames: { customapp1: 'Left Rig Overlay' } }))
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(notifyMock).toHaveBeenCalledWith(expect.stringContaining('Left Rig Overlay'), 'warn')
      expect(notifyMock).not.toHaveBeenCalledWith(expect.stringContaining('Custom App 1'), 'warn')
    } finally {
      harness.unmount()
    }
  })
})

// #898. A path pasted or typed into a slot kept the previous executable's icon
// after Save. `get-file-icon` only answers for paths already in the store or
// just picked through Browse, so the icon cannot be fetched while the path is
// being typed, and the store-changed reload that would fetch it afterwards is
// skipped for the provider's own save on purpose (#480). The save itself is the
// moment the path becomes fetchable, so it refetches, with the same rule Browse
// applies: an icon replaces the old one, no icon drops it (#428).
describe('useSettingsSave (#898): icons follow the paths that were just saved', () => {
  test('a successful save refetches the icon of every persisted app path', async () => {
    getFileIconMock.mockResolvedValue('data:image/png;base64,NEW')

    const harness = await renderSave(
      buildArgs({ appIcons: { simhub: 'data:image/png;base64,OLD' } })
    )
    try {
      await act(async () => {
        await harness.handleSave()
      })

      // The persisted (trimmed) path, and only that: the empty sentinel is not
      // a file to ask about.
      expect(getFileIconMock).toHaveBeenCalledTimes(1)
      expect(getFileIconMock).toHaveBeenCalledWith('C:/Tools/SimHub.exe')
      expect(applyUpdaters(setAppIconsMock, { simhub: 'data:image/png;base64,OLD' })).toEqual({
        simhub: 'data:image/png;base64,NEW'
      })
    } finally {
      harness.unmount()
    }
  })

  test('a path whose executable has no icon drops the stale one instead of keeping it', async () => {
    getFileIconMock.mockResolvedValue(null)

    const harness = await renderSave(
      buildArgs({ appIcons: { simhub: 'data:image/png;base64,OLD' } })
    )
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(applyUpdaters(setAppIconsMock, { simhub: 'data:image/png;base64,OLD' })).toEqual({})
    } finally {
      harness.unmount()
    }
  })

  test('an icon Browse picked while the save was in flight survives the refetch', async () => {
    getFileIconMock.mockResolvedValue('data:image/png;base64,NEW')

    const harness = await renderSave(buildArgs())
    try {
      await act(async () => {
        await harness.handleSave()
      })

      // The updater is applied to state that gained a key after the save
      // started; a value write would have discarded it.
      expect(
        applyUpdaters(setAppIconsMock, { customapp1: 'data:image/png;base64,BROWSED' })
      ).toEqual({
        customapp1: 'data:image/png;base64,BROWSED',
        simhub: 'data:image/png;base64,NEW'
      })
    } finally {
      harness.unmount()
    }
  })

  test('a load error is cleared for a key whose icon changed and kept for the rest', async () => {
    getFileIconMock.mockImplementation((path: string) =>
      Promise.resolve(
        path === 'C:/Tools/SimHub.exe' ? 'data:image/png;base64,NEW' : 'data:image/png;base64,SAME'
      )
    )

    const harness = await renderSave(
      buildArgs({
        appPaths: { simhub: 'C:/Tools/SimHub.exe', other: 'C:/Tools/Other.exe' },
        appIcons: { simhub: 'data:image/png;base64,OLD', other: 'data:image/png;base64,SAME' }
      })
    )
    try {
      await act(async () => {
        await harness.handleSave()
      })

      const errors = applyUpdaters(
        setIconLoadErrorsMock,
        new Set(['simhub', 'other', 'tracktitan'])
      )
      // simhub's image changed, so its failure to decode is stale; other's did
      // not, and tracktitan's is a bundled icon this save never touched.
      expect([...errors].sort()).toEqual(['other', 'tracktitan'])
    } finally {
      harness.unmount()
    }
  })

  // A fetched icon belongs to the path it was fetched for. A slot the user
  // moved on from while the save was in flight keeps whatever it shows: the
  // save-race guard keeps the draft path, and the icon must not be handed the
  // executable that path left behind (review bot and Codex on #936).
  test('a slot retyped during the save keeps its draft and is not given the icon of the path it left', async () => {
    const versions = { current: createSettingsObjectVersions() }
    const latest = buildArgs().latestSettingsObjects
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) => {
      // The user retypes the slot's path while the write is in flight.
      versions.current.appPaths += 1
      latest.current = {
        ...latest.current,
        appPaths: { ...latest.current.appPaths, simhub: 'C:/Tools/Retyped.exe' }
      }
      return Promise.resolve({ settings: patch, dropped: [] })
    })
    getFileIconMock.mockResolvedValue('data:image/png;base64,WRITTEN')

    const harness = await renderSave(
      buildArgs({
        settingsObjectEditVersions: versions,
        latestSettingsObjects: latest,
        appIcons: { simhub: 'data:image/png;base64,OLD' }
      })
    )
    try {
      await act(async () => {
        await harness.handleSave()
      })

      // The draft survives, as before this PR.
      expect(setAppPathsMock).not.toHaveBeenCalled()
      // The fetch was for the persisted path (the draft would be refused), and
      // its answer is not applied to a slot that no longer shows that path.
      expect(getFileIconMock).toHaveBeenCalledWith('C:/Tools/SimHub.exe')
      expect(applyUpdaters(setAppIconsMock, { simhub: 'data:image/png;base64,OLD' })).toEqual({
        simhub: 'data:image/png;base64,OLD'
      })
      expect(applyUpdaters(setIconLoadErrorsMock, new Set(['simhub']))).toEqual(new Set(['simhub']))
    } finally {
      harness.unmount()
    }
  })

  // The same rule is what keeps a Browse safe: Browse sets the slot's icon the
  // moment the dialog closes, and a refetch for the path the save wrote would
  // overwrite it whenever the fetch settles second.
  test('a slot Browsed to another executable during the save keeps the Browse icon', async () => {
    const versions = { current: createSettingsObjectVersions() }
    const latest = buildArgs().latestSettingsObjects
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) => {
      // Browse lands on the same slot while the write is in flight. It edits
      // through updateSettingsObject, which bumps the field's version and the
      // mirror alike; modelling only the mirror would be a Browse that the
      // save-race guard cannot see.
      versions.current.appPaths += 1
      latest.current = {
        ...latest.current,
        appPaths: { ...latest.current.appPaths, simhub: 'C:/Tools/Browsed.exe' }
      }
      return Promise.resolve({ settings: patch, dropped: [] })
    })
    getFileIconMock.mockResolvedValue('data:image/png;base64,WRITTEN')

    const harness = await renderSave(
      buildArgs({ settingsObjectEditVersions: versions, latestSettingsObjects: latest })
    )
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(applyUpdaters(setAppIconsMock, { simhub: 'data:image/png;base64,BROWSED' })).toEqual({
        simhub: 'data:image/png;base64,BROWSED'
      })
    } finally {
      harness.unmount()
    }
  })

  // The path the store keeps is the sanitizer's form of what was typed: trimmed,
  // one matched pair of quotes removed (#859, the "Copy as path" case this
  // issue is mostly about). The slot on screen still holds the raw input, so
  // "still shows the path it was fetched for" has to be judged in that form or
  // the pasted path is exactly the one that never gets its icon (Codex on #936).
  // The write-back is skipped here on purpose (another slot edited mid-save),
  // so nothing but the comparison itself can make this pass.
  test('a pasted "Copy as path" value gets its icon once the sanitizer has stripped the quotes', async () => {
    const versions = { current: createSettingsObjectVersions() }
    const pastedPaths = { simhub: '"C:/Tools/SimHub.exe"', iracing: '' }
    const latest = buildArgs().latestSettingsObjects
    latest.current = { ...latest.current, appPaths: pastedPaths }
    saveSettingsMock.mockImplementation((patch: Record<string, unknown>) => {
      versions.current.appPaths += 1
      return Promise.resolve({
        settings: { ...patch, appPaths: { simhub: 'C:/Tools/SimHub.exe', iracing: '' } },
        dropped: []
      })
    })
    getFileIconMock.mockResolvedValue('data:image/png;base64,NEW')

    const harness = await renderSave(
      buildArgs({
        appPaths: pastedPaths,
        settingsObjectEditVersions: versions,
        latestSettingsObjects: latest
      })
    )
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(setAppPathsMock).not.toHaveBeenCalled()
      expect(getFileIconMock).toHaveBeenCalledWith('C:/Tools/SimHub.exe')
      expect(applyUpdaters(setAppIconsMock, {})).toEqual({ simhub: 'data:image/png;base64,NEW' })
    } finally {
      harness.unmount()
    }
  })

  // The mirror useSettingsState keeps of the latest records is written by every
  // edit and by the load; a write-back is a value change like either, and
  // leaving it out kept the raw input past the sanitizer's normalization.
  test('the write-back keeps the latest-records mirror in step with what was persisted', async () => {
    const latest = buildArgs().latestSettingsObjects

    const harness = await renderSave(buildArgs({ latestSettingsObjects: latest }))
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(latest.current).toEqual({
        appPaths: SAVED_APP_PATHS,
        appNames: { simhub: 'SimHub' },
        appArgs: SAVED_APP_ARGS,
        gamePaths: SAVED_GAME_PATHS
      })
    } finally {
      harness.unmount()
    }
  })

  test('a failed save refetches nothing', async () => {
    saveSettingsMock.mockRejectedValue(new Error('disk full'))
    getFileIconMock.mockResolvedValue('data:image/png;base64,NEW')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const harness = await renderSave(buildArgs())
    try {
      await act(async () => {
        await harness.handleSave()
      })

      expect(getFileIconMock).not.toHaveBeenCalled()
      expect(setAppIconsMock).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
      harness.unmount()
    }
  })

  test('an icon fetch that throws does not turn a saved settings into a failed one', async () => {
    getFileIconMock.mockRejectedValue(new Error('shell unavailable'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const harness = await renderSave(buildArgs())
    try {
      let result: boolean | undefined
      await act(async () => {
        result = await harness.handleSave()
      })

      expect(result).toBe(true)
      expect(notifyMock).toHaveBeenCalledWith('Settings saved!', 'success', 2500)
      expect(notifyMock).not.toHaveBeenCalledWith('Failed to save settings', 'error')
      expect(setAppIconsMock).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
      harness.unmount()
    }
  })
})
