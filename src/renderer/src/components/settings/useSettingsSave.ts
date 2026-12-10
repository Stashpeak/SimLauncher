import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { saveProfiles, saveSettings as persistSettings } from '../../lib/store'
import { GAMES, getUtilities, type Profiles } from '../../lib/config'
import { getToastDuration } from '../../lib/profileSwitchMessages'
import type { ThemeMode } from '../../lib/theme'
import { refreshAppIcons } from './appIcons'
import { describeFirstReady, describeReadySentence, type ReadyHints } from './readyHints'
import {
  getSettingsObjectChangesDuringSave,
  type SettingsObjectRecords,
  type SettingsObjectVersions
} from './saveRace'
import { dropEmptyEntries, normalizeLaunchDelayMs } from './settingsUtils'

// A dropped custom app name can itself be the too-long value being reported —
// cap the label so the toast stays readable instead of echoing 100+ chars.
const MAX_DROPPED_LABEL_LENGTH = 40

// Reason shown when the main-process sanitizer rejects an entry rather than
// persisting it. Driven by the reason the sanitizer actually rejected FOR —
// a legitimately-named .exe can be rejected purely for path length, and the
// warning must not misstate that as an extension problem. #669
function getDroppedEntryReason(entry: DroppedSettingsEntry): string {
  if (entry.reason === 'not-an-exe') {
    return 'must be an .exe path'
  }
  // Only arguments are checked for this (#861): an invisible or bidi-control
  // character, which could make the import preview show something else.
  if (entry.reason === 'invalid-character') {
    return 'arguments contain an invisible character'
  }
  switch (entry.field) {
    case 'appNames':
      return 'name is too long'
    case 'appArgs':
      return 'arguments are too long'
    default:
      return 'path is too long'
  }
}

// Resolves a dropped entry's key to the label the user sees in the UI (game
// title, or app slot name/custom label) so the warning is legible instead of
// showing a raw internal key like "customapp3".
function getDroppedEntryLabel(
  entry: DroppedSettingsEntry,
  appNames: Record<string, string>,
  customSlots: number
): string {
  let label: string
  if (entry.field === 'gamePaths') {
    label = GAMES.find((game) => game.key === entry.key)?.name ?? entry.key
  } else {
    const utility = getUtilities(customSlots).find((candidate) => candidate.key === entry.key)
    label = appNames[entry.key] || utility?.name || entry.key
  }

  return label.length > MAX_DROPPED_LABEL_LENGTH
    ? `${label.slice(0, MAX_DROPPED_LABEL_LENGTH)}…`
    : label
}

function buildDroppedEntriesWarning(
  dropped: DroppedSettingsEntry[],
  appNames: Record<string, string>,
  customSlots: number
): string {
  const details = dropped
    .map(
      (entry) =>
        `${getDroppedEntryLabel(entry, appNames, customSlots)} (${getDroppedEntryReason(entry)})`
    )
    .join(', ')

  return `Not saved: ${details}`
}

interface SettingsStateSnapshot {
  appPaths: Record<string, string>
  appNames: Record<string, string>
  appArgs: Record<string, string>
  profiles: Profiles
  gamePaths: Record<string, string>
  customSlots: number
  accentPreset: string
  accentCustom: string
  accentBgTint: boolean
  themeMode: ThemeMode
  focusActiveTitle: boolean
  launchDelayMs: number
  startWithWindows: boolean
  startMinimized: boolean
  minimizeToTray: boolean
  showTrayIcon: boolean
  gracefulCloseEnabled: boolean
  autoCheckUpdates: boolean
  zoomFactor: number
}

// Paths only need whitespace trimmed; an empty string is a valid sentinel
// meaning "not configured" and must be preserved so the store can clear it.
function trimPathRecord(paths: Record<string, string>) {
  return Object.fromEntries(Object.entries(paths).map(([key, value]) => [key, value.trim()]))
}

// Args entries with a blank value after trimming are dropped entirely rather
// than stored as empty strings — avoids passing a bare "" to the launcher and
// keeps the persisted JSON clean.
function trimStringRecord(values: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(values)
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value.length > 0)
  )
}

interface UseSettingsSaveArgs {
  appPaths: Record<string, string>
  appNames: Record<string, string>
  appArgs: Record<string, string>
  profiles: Profiles
  gamePaths: Record<string, string>
  customSlots: number
  accentPreset: string
  accentCustom: string
  accentBgTint: boolean
  themeMode: ThemeMode
  focusActiveTitle: boolean
  launchDelayMs: number
  startMinimized: boolean
  minimizeToTray: boolean
  showTrayIcon: boolean
  gracefulCloseEnabled: boolean
  autoCheckUpdates: boolean
  startWithWindows: boolean
  zoomFactor: number
  currentSettingsState: SettingsStateSnapshot
  profilesChanged: boolean
  getBaseline: () => SettingsStateSnapshot | null
  settingsObjectEditVersions: MutableRefObject<SettingsObjectVersions>
  notify: (message: string, type: 'success' | 'error' | 'warn', duration?: number) => void
  resetDirty: (state?: SettingsStateSnapshot) => void
  setAppPaths: (appPaths: Record<string, string>) => void
  setAppNames: (appNames: Record<string, string>) => void
  setGamePaths: (gamePaths: Record<string, string>) => void
  setAppArgs: (appArgs: Record<string, string>) => void
  setLaunchDelayMs: (launchDelayMs: number) => void
  appIcons: Record<string, string>
  setAppIcons: Dispatch<SetStateAction<Record<string, string>>>
  setIconLoadErrors: Dispatch<SetStateAction<Set<string>>>
  latestSettingsObjects: MutableRefObject<SettingsObjectRecords>
  /** The notes this save leaves under the rows it set up first (#1122). */
  onReadyHints: (hints: ReadyHints) => void
}

export function useSettingsSave({
  appPaths,
  appNames,
  appArgs,
  profiles,
  gamePaths,
  customSlots,
  accentPreset,
  accentCustom,
  accentBgTint,
  themeMode,
  focusActiveTitle,
  launchDelayMs,
  startMinimized,
  minimizeToTray,
  showTrayIcon,
  gracefulCloseEnabled,
  autoCheckUpdates,
  startWithWindows,
  zoomFactor,
  currentSettingsState,
  profilesChanged,
  getBaseline,
  settingsObjectEditVersions,
  notify,
  resetDirty,
  setAppPaths,
  setAppNames,
  setGamePaths,
  setAppArgs,
  setLaunchDelayMs,
  appIcons,
  setAppIcons,
  setIconLoadErrors,
  latestSettingsObjects,
  onReadyHints
}: UseSettingsSaveArgs): { handleSave: () => Promise<boolean> } {
  const handleSave = useCallback(async (): Promise<boolean> => {
    try {
      const normalizedLaunchDelayMs = normalizeLaunchDelayMs(launchDelayMs)
      const trimmedAppPaths = trimPathRecord(appPaths)
      const trimmedGamePaths = trimPathRecord(gamePaths)
      const trimmedAppArgs = trimStringRecord(appArgs)
      // Snapshot versions before the await so we can detect edits that arrive
      // while the IPC write is in flight (the race window).
      const settingsObjectEditVersionsAtSave = { ...settingsObjectEditVersions.current }
      const savedSettingsObjects = {
        appPaths: trimmedAppPaths,
        appNames,
        appArgs: trimmedAppArgs,
        gamePaths: trimmedGamePaths
      }

      const [saveResult] = await Promise.all([
        persistSettings({
          appPaths: savedSettingsObjects.appPaths,
          appNames: savedSettingsObjects.appNames,
          appArgs: savedSettingsObjects.appArgs,
          gamePaths: savedSettingsObjects.gamePaths,
          customSlots,
          accentPreset,
          accentCustom,
          accentBgTint,
          themeMode,
          focusActiveTitle,
          launchDelayMs: normalizedLaunchDelayMs,
          startMinimized,
          minimizeToTray,
          showTrayIcon,
          gracefulCloseEnabled,
          autoCheckUpdates,
          startWithWindows,
          zoomFactor
        }),
        // Only a copy Settings changed itself, by removing a custom slot.
        // save-profiles replaces every stored profile, so writing an
        // unchanged copy undid any profile save that landed after Settings
        // loaded it: a profile switch finishing while Settings was open, or
        // Save All's own profile editor save (#1100).
        profilesChanged ? saveProfiles(profiles) : undefined
      ])
      const persistedSettings = saveResult.settings
      const changedDuringSave = getSettingsObjectChangesDuringSave(
        settingsObjectEditVersionsAtSave,
        settingsObjectEditVersions.current
      )

      // Only push the persisted value back into state when the user hasn't
      // edited the field since the save started — avoids overwriting a
      // concurrent edit with the (now-stale) pre-save copy. Using the
      // RETURNED persisted value (not the renderer's pre-save copy) means an
      // entry the sanitizer rejected is reflected as gone here too, instead
      // of lingering in the input as if it had been saved. #669
      if (!changedDuringSave.appPaths) setAppPaths(persistedSettings.appPaths)
      // appNames was the one tracked dictionary with no write-back (#711). Its
      // absence did not just leave a rejected value on screen: the baseline
      // below IS built from persistedSettings, so live state kept a key the
      // baseline lacked and useDirtyTracking re-derived isDirty back to true
      // immediately after resetDirty cleared it. The panel then stayed dirty
      // for the rest of the session, through every later save.
      if (!changedDuringSave.appNames) setAppNames(persistedSettings.appNames)
      if (!changedDuringSave.gamePaths) setGamePaths(persistedSettings.gamePaths)
      if (!changedDuringSave.appArgs) setAppArgs(persistedSettings.appArgs)

      // The mirror useSettingsState keeps of the latest records is written by
      // every edit and by the load; a write-back is a value change like either.
      // Left out, the mirror kept the raw input past the sanitizer's own
      // normalization, so a pasted "Copy as path" value with its quotes no
      // longer matched the path that had just been stored (Codex on #936).
      // Same guard per field as the write-backs above: an edit made mid-save
      // is the latest value, not the persisted copy.
      const mirror = latestSettingsObjects.current
      latestSettingsObjects.current = {
        appPaths: changedDuringSave.appPaths ? mirror.appPaths : persistedSettings.appPaths,
        appNames: changedDuringSave.appNames ? mirror.appNames : persistedSettings.appNames,
        appArgs: changedDuringSave.appArgs ? mirror.appArgs : persistedSettings.appArgs,
        gamePaths: changedDuringSave.gamePaths ? mirror.gamePaths : persistedSettings.gamePaths
      }

      setLaunchDelayMs(persistedSettings.launchDelayMs)

      // The save that takes games, or companion apps, from none to some names
      // them, in this one toast, and leaves a note under the row (#1122). Read
      // from the baseline as stored and from what main saved, so a path it
      // refused counts for nothing. Every other save is unchanged, and this
      // one ends any note an earlier save left.
      const baseline = getBaseline()
      // No baseline means nothing was loaded to compare with, so nothing is
      // called first.
      const ready = baseline
        ? describeFirstReady(baseline, { ...persistedSettings, customSlots })
        : { hints: {}, names: [] }
      const readySentence = describeReadySentence(ready.names)
      if (saveResult.dropped.length > 0) {
        const warning = buildDroppedEntriesWarning(saveResult.dropped, appNames, customSlots)
        notify(readySentence ? `${warning}. ${readySentence}` : warning, 'warn')
      } else if (readySentence) {
        const message = `Settings saved. ${readySentence}`
        notify(message, 'success', getToastDuration(message, 'success'))
      } else {
        notify('Settings saved!', 'success', 2500)
      }
      onReadyHints(ready.hints)

      // The new dirty baseline uses the PERSISTED settings, not the renderer's
      // pre-save copy: the baseline must reflect what is actually on disk, so
      // edits made while the save was awaiting stay visibly dirty (re-saveable)
      // instead of silently looking already-saved, and rejected entries never
      // silently re-baseline as if they had been saved.
      //
      // The four record fields are normalized the same way
      // currentSettingsState normalizes its live copies (#958):
      // preserveRejectedSettingsEntries (store.ts) can carry a previously
      // stored legacy `key: ''` entry back into persistedSettings for a
      // rejected built-in-slot edit, and get-settings does not sanitize on
      // read either. Spreading persistedSettings in unnormalized would put
      // that `''` entry into the baseline while currentSettingsState's memo
      // keeps dropping it from the live comparison, so isDirty would never
      // clear again.
      //
      // Unwritten profiles keep the LATEST baseline's copy rather than this
      // render's: a profile save during the await refreshed it (useSettingsLoad)
      // after this callback was created (#1100).
      resetDirty({
        ...currentSettingsState,
        ...persistedSettings,
        appPaths: dropEmptyEntries(persistedSettings.appPaths),
        appNames: dropEmptyEntries(persistedSettings.appNames),
        appArgs: dropEmptyEntries(persistedSettings.appArgs),
        gamePaths: dropEmptyEntries(persistedSettings.gamePaths),
        profiles: profilesChanged ? profiles : (getBaseline()?.profiles ?? profiles)
      })

      // After the baseline and the toast: the icons are a picture of what was
      // just written, not part of whether the write happened (#898).
      //
      // Not behind `changedDuringSave.appPaths` like the write-backs above,
      // because that guard is per field and a retyped slot must not cost the
      // untouched slots their icons. The per-slot version of the same guard
      // lives inside: a result is applied only while the slot still shows the
      // path it was fetched for (review bot and Codex on #936).
      await refreshAppIcons(
        persistedSettings.appPaths,
        () => latestSettingsObjects.current.appPaths,
        appIcons,
        setAppIcons,
        setIconLoadErrors
      )
      return true
    } catch (err) {
      notify('Failed to save settings', 'error')
      console.error(err)
      return false
    }
  }, [
    appArgs,
    appNames,
    appPaths,
    accentBgTint,
    accentCustom,
    accentPreset,
    autoCheckUpdates,
    currentSettingsState,
    customSlots,
    focusActiveTitle,
    getBaseline,
    gamePaths,
    launchDelayMs,
    gracefulCloseEnabled,
    minimizeToTray,
    showTrayIcon,
    notify,
    profiles,
    profilesChanged,
    resetDirty,
    startMinimized,
    startWithWindows,
    themeMode,
    zoomFactor,
    settingsObjectEditVersions,
    setAppPaths,
    setAppNames,
    setGamePaths,
    setAppArgs,
    setLaunchDelayMs,
    appIcons,
    setAppIcons,
    setIconLoadErrors,
    latestSettingsObjects,
    onReadyHints
  ])

  return { handleSave }
}
