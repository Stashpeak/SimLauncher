import { useCallback, useEffect, type MutableRefObject } from 'react'
import {
  BUILT_IN_UTILITIES,
  DEFAULT_ACCENT_COLOR,
  GAMES,
  isRecord,
  normalizeProfiles,
  resolveCustomSlots,
  type Profiles
} from '../../lib/config'
import { getAssetData } from '../../lib/electron'
import { getProfiles, getSettings, onStoreConfigChanged } from '../../lib/store'
import { normalizeThemeMode, type ThemeMode } from '../../lib/theme'
import { fetchAppIcons } from './appIcons'
import { dropEmptyEntries, normalizeLaunchDelayMs } from './settingsUtils'
import type { SettingsObjectRecords } from './saveRace'
import type { SettingsStateSnapshot } from './useSettingsState'

type StoreConfigChangePayload = Parameters<typeof onStoreConfigChanged>[0] extends (
  payload: infer Payload
) => void
  ? Payload
  : never

interface UseSettingsLoadArgs {
  themeRef: MutableRefObject<{ setThemeMode: (mode: ThemeMode) => void }>
  latestSettingsObjects: MutableRefObject<SettingsObjectRecords>
  resetDirty: (state?: SettingsStateSnapshot, stillDirty?: boolean) => void
  hasUnsavedChanges: (keys?: (keyof SettingsStateSnapshot)[]) => boolean
  getBaseline: () => SettingsStateSnapshot | null
  setLoading: (loading: boolean) => void
  setAppPaths: (appPaths: Record<string, string>) => void
  setAppNames: (appNames: Record<string, string>) => void
  setAppArgs: (appArgs: Record<string, string>) => void
  setProfiles: (profiles: Profiles) => void
  setGamePaths: (gamePaths: Record<string, string>) => void
  setCustomSlots: (customSlots: number) => void
  setAccentPreset: (accentPreset: string) => void
  setAccentCustom: (accentCustom: string) => void
  setAccentBgTint: (accentBgTint: boolean) => void
  setThemeMode: (themeMode: ThemeMode) => void
  setFocusActiveTitle: (focusActiveTitle: boolean) => void
  setLaunchDelayMs: (launchDelayMs: number) => void
  setStartWithWindows: (startWithWindows: boolean) => void
  setStartMinimized: (startMinimized: boolean) => void
  setMinimizeToTray: (minimizeToTray: boolean) => void
  setShowTrayIcon: (showTrayIcon: boolean) => void
  setGracefulCloseEnabled: (gracefulCloseEnabled: boolean) => void
  setAutoCheckUpdates: (autoCheckUpdates: boolean) => void
  setZoomFactor: (zoomFactor: number) => void
  setIsCustomColor: (isCustomColor: boolean) => void
  setAppIcons: (appIcons: Record<string, string>) => void
  setGameIcons: (gameIcons: Record<string, string>) => void
  setUtilityIcons: (utilityIcons: Record<string, string>) => void
}

export function useSettingsLoad({
  themeRef,
  latestSettingsObjects,
  resetDirty,
  hasUnsavedChanges,
  getBaseline,
  setLoading,
  setAppPaths,
  setAppNames,
  setAppArgs,
  setProfiles,
  setGamePaths,
  setCustomSlots,
  setAccentPreset,
  setAccentCustom,
  setAccentBgTint,
  setThemeMode,
  setFocusActiveTitle,
  setLaunchDelayMs,
  setStartWithWindows,
  setStartMinimized,
  setMinimizeToTray,
  setShowTrayIcon,
  setGracefulCloseEnabled,
  setAutoCheckUpdates,
  setZoomFactor,
  setIsCustomColor,
  setAppIcons,
  setGameIcons,
  setUtilityIcons
}: UseSettingsLoadArgs): { loadSettingsFromStore: () => Promise<SettingsStateSnapshot> } {
  const loadSettingsFromStore = useCallback(async (): Promise<SettingsStateSnapshot> => {
    const [settings, savedProfiles] = await Promise.all([getSettings(), getProfiles()])
    const typedProfiles = normalizeProfiles(savedProfiles)
    const loadedThemeMode = normalizeThemeMode(settings.themeMode)

    // Snapshot of exactly what lands in state below. Key order mirrors the
    // currentSettingsState memo in useSettingsState — the dirty baseline is a
    // JSON string compare, so a re-ordered snapshot would read as permanently
    // dirty (#480).
    //
    // appPaths/appNames/appArgs/gamePaths are normalized here the same way
    // currentSettingsState normalizes its live copies (#958): a config saved
    // by a build before the main-process sanitizers existed, or hand-edited,
    // can still hold a stored `key: ''` entry, and get-settings does not
    // sanitize on read. Normalizing only the live side and not this baseline
    // left that legacy entry un-droppable, since every later store-changed
    // reload (e.g. a per-game profile save) re-baselined to the raw `''`
    // entry while the memo kept dropping it, so isDirty and the section dot
    // never cleared. An absent key renders identically to an empty one in
    // every input here (`appPaths[key] || ''` and friends), so dropping it
    // from state too is safe.
    const snapshot: SettingsStateSnapshot = {
      appPaths: dropEmptyEntries(settings.appPaths),
      appNames: dropEmptyEntries(settings.appNames),
      appArgs: dropEmptyEntries(settings.appArgs),
      profiles: typedProfiles,
      gamePaths: dropEmptyEntries(settings.gamePaths),
      customSlots: resolveCustomSlots(
        settings.customSlots,
        settings.appPaths,
        settings.appNames,
        ...Object.values(typedProfiles).filter(isRecord)
      ),
      accentPreset: settings.accentPreset || DEFAULT_ACCENT_COLOR,
      accentCustom: settings.accentCustom || '',
      accentBgTint: settings.accentBgTint || false,
      themeMode: loadedThemeMode,
      focusActiveTitle: settings.focusActiveTitle !== false,
      launchDelayMs: normalizeLaunchDelayMs(settings.launchDelayMs),
      startWithWindows: settings.startWithWindows || false,
      startMinimized: settings.startMinimized || false,
      minimizeToTray: settings.minimizeToTray || false,
      showTrayIcon: settings.showTrayIcon ?? true,
      // Opt-in, so anything other than an explicit true stays off (#659).
      gracefulCloseEnabled: settings.gracefulCloseEnabled === true,
      autoCheckUpdates: settings.autoCheckUpdates !== false,
      zoomFactor: Number.isFinite(settings.zoomFactor) ? settings.zoomFactor : 1.0
    }

    latestSettingsObjects.current = {
      appPaths: snapshot.appPaths,
      appNames: snapshot.appNames,
      appArgs: snapshot.appArgs,
      gamePaths: snapshot.gamePaths
    }

    setAppPaths(snapshot.appPaths)
    setAppNames(snapshot.appNames)
    setAppArgs(snapshot.appArgs)
    setProfiles(snapshot.profiles)
    setGamePaths(snapshot.gamePaths)
    setCustomSlots(snapshot.customSlots)
    setAccentPreset(snapshot.accentPreset)
    setAccentCustom(snapshot.accentCustom)
    setAccentBgTint(snapshot.accentBgTint)
    setThemeMode(snapshot.themeMode)
    themeRef.current.setThemeMode(snapshot.themeMode)
    setFocusActiveTitle(snapshot.focusActiveTitle)
    setLaunchDelayMs(snapshot.launchDelayMs)
    setStartWithWindows(snapshot.startWithWindows)
    setStartMinimized(snapshot.startMinimized)
    setMinimizeToTray(snapshot.minimizeToTray)
    setShowTrayIcon(snapshot.showTrayIcon)
    setGracefulCloseEnabled(snapshot.gracefulCloseEnabled)
    setAutoCheckUpdates(snapshot.autoCheckUpdates)
    setZoomFactor(snapshot.zoomFactor)

    setIsCustomColor(settings.accentPreset === 'custom')

    const fetchedIcons = await fetchAppIcons(settings.appPaths)
    const icons: Record<string, string> = {}
    for (const [key, icon] of Object.entries(fetchedIcons)) {
      if (icon) icons[key] = icon
    }
    setAppIcons(icons)

    const gameIconEntries = await Promise.all(
      GAMES.map(async (game) => {
        const filename = game.icon.split('/').pop() || ''
        return [game.key, await getAssetData(filename)] as const
      })
    )
    const gIcons: Record<string, string> = {}
    for (const [key, data] of gameIconEntries) {
      if (data) gIcons[key] = data
    }
    setGameIcons(gIcons)

    // Bundled fallback icons for built-in utilities that ship one (#652) —
    // e.g. Track Titan's tray Datalogger, whose shell icon extraction above
    // (appIcons) commonly fails, leaving nothing to show without this.
    const utilityIconEntries = await Promise.all(
      BUILT_IN_UTILITIES.filter((utility) => utility.icon).map(async (utility) => {
        const filename = (utility.icon as string).split('/').pop() || ''
        return [utility.key, await getAssetData(filename)] as const
      })
    )
    const uIcons: Record<string, string> = {}
    for (const [key, data] of utilityIconEntries) {
      if (data) uIcons[key] = data
    }
    setUtilityIcons(uIcons)

    setLoading(false)
    return snapshot
  }, [
    latestSettingsObjects,
    setAccentBgTint,
    setAccentCustom,
    setAccentPreset,
    setAppArgs,
    setAppIcons,
    setAppNames,
    setAppPaths,
    setAutoCheckUpdates,
    setCustomSlots,
    setFocusActiveTitle,
    setGameIcons,
    setGamePaths,
    setIsCustomColor,
    setLaunchDelayMs,
    setLoading,
    setMinimizeToTray,
    setShowTrayIcon,
    setGracefulCloseEnabled,
    setProfiles,
    setStartMinimized,
    setStartWithWindows,
    setThemeMode,
    setUtilityIcons,
    setZoomFactor,
    themeRef
  ])

  useEffect(() => {
    void loadSettingsFromStore()
  }, [loadSettingsFromStore])

  // A profile save while Settings holds unsaved edits (#1100): take the stored
  // profiles into state and baseline, and nothing else, so the edits stay and
  // the next Settings save (which leaves unchanged profiles alone) does not
  // undo that profile save. Skipped when Settings has changed its profiles
  // copy itself, by removing a custom slot: its save writes that copy.
  const refreshProfiles = useCallback(async () => {
    if (hasUnsavedChanges(['profiles'])) return
    const stored = normalizeProfiles(await getProfiles())
    const baseline = getBaseline()
    if (!baseline || hasUnsavedChanges(['profiles'])) return
    setProfiles(stored)
    // Still dirty by construction: some other field is.
    resetDirty({ ...baseline, profiles: stored }, true)
  }, [getBaseline, hasUnsavedChanges, resetDirty, setProfiles])

  useEffect(() => {
    return onStoreConfigChanged((payload: StoreConfigChangePayload) => {
      // Skip only the bulk writes this provider itself performs on save.
      // 'save-profile' (singular, the per-game editor/GameRow save) must keep
      // reloading: it refreshes our profiles copy (which the settings save
      // writes back to the store after a custom slot removal) so it can't
      // resurrect deleted profiles.
      if (payload.reason === 'save-settings' || payload.reason === 'save-profiles') return
      // Nor over unsaved edits, which a full reload would replace with the
      // stored values the user changed (#1100). Save All with a profile editor
      // that live-sync dirtied saves the editor first, and reloading here
      // reverted the theme and the rest on screen, so the next save wrote
      // them to disk. An imported config still replaces everything.
      if (payload.reason !== 'import-config' && hasUnsavedChanges()) {
        if (payload.reason === 'save-profile') void refreshProfiles()
        return
      }
      // Re-baseline from the EXACT snapshot that was loaded. resetDirty()
      // without arguments would serialize a previous render's currentState and
      // leave a phantom dirty diff on whatever the reload changed — that was
      // the ghost "Utility Apps" dot after every profile save (#480).
      void loadSettingsFromStore().then((snapshot) => resetDirty(snapshot))
    })
  }, [hasUnsavedChanges, loadSettingsFromStore, refreshProfiles, resetDirty])

  return { loadSettingsFromStore }
}
