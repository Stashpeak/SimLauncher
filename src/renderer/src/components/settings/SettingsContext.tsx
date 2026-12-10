import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useDirtyTracking } from '../../hooks/useDirtyTracking'
import { getUtilities } from '../../lib/config'
import { browsePath, getFileIcon, setPendingMinimizeToTray, setZoom } from '../../lib/electron'
import type { ThemeMode } from '../../lib/theme'
import { useTheme } from '../../contexts/ThemeContext'
import { useNotify } from '../Notify'
import { AppearanceContext, type AppearanceContextValue } from './AppearanceContext'
import { AppsContext, type AppsContextValue } from './AppsContext'
import { BehaviorContext, type BehaviorContextValue } from './BehaviorContext'
import { GamesContext, type GamesContextValue } from './GamesContext'
import { SettingsMetaContext, type SettingsMetaContextValue } from './SettingsMetaContext'
import { useConfigIO } from './useConfigIO'
import { useCustomSlots } from './useCustomSlots'
import { useSettingsLoad } from './useSettingsLoad'
import { useSettingsSave } from './useSettingsSave'
import { ReadyHintsContext, useReadyHintsState } from './readyHints'
import { useSettingsState } from './useSettingsState'

export function SettingsProvider({
  children,
  onDirtyChange,
  onConfigImported
}: {
  children: ReactNode
  onDirtyChange?: (isDirty: boolean) => void
  onConfigImported?: () => void
}): ReactNode {
  const { notify } = useNotify()
  const theme = useTheme()
  // Ref keeps themeRef.current always pointing at the latest theme object so
  // that useSettingsLoad's loadSettingsFromStore callback (whose dependency
  // array deliberately omits `theme`) can call theme.setThemeMode without
  // closing over a stale theme.
  const themeRef = useRef(theme)
  themeRef.current = theme

  const {
    state: {
      loading,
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
      startWithWindows,
      startMinimized,
      minimizeToTray,
      showTrayIcon,
      gracefulCloseEnabled,
      autoCheckUpdates,
      zoomFactor,
      isCustomColor,
      appIcons,
      gameIcons,
      utilityIcons,
      iconLoadErrors
    },
    setters: {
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
      setUtilityIcons,
      setIconLoadErrors
    },
    updateSettingsObject,
    settingsObjectEditVersions,
    latestSettingsObjects,
    currentSettingsState
  } = useSettingsState()

  const dirtyTracking = useDirtyTracking(currentSettingsState, loading)
  const { isDirty, resetDirty, getDirtySubset } = dirtyTracking

  const dirtySections = useMemo(
    () => ({
      appearance: getDirtySubset([
        'accentPreset',
        'accentCustom',
        'accentBgTint',
        'themeMode',
        'focusActiveTitle',
        'zoomFactor'
      ]),
      behavior: getDirtySubset([
        'startWithWindows',
        'startMinimized',
        'minimizeToTray',
        'showTrayIcon',
        'gracefulCloseEnabled',
        'launchDelayMs'
      ]),
      games: getDirtySubset(['gamePaths']),
      apps: getDirtySubset(['appPaths', 'appNames', 'appArgs', 'customSlots', 'profiles']),
      // The auto-check-updates toggle lives in the About section (not Config,
      // which only has export/import actions and never goes dirty).
      about: getDirtySubset(['autoCheckUpdates'])
    }),
    // getDirtySubset is recreated whenever currentState OR the baseline changes
    // (the baseline resets on save), so the per-section dots clear correctly
    // after a save without keeping stale flags (#279 Codex P2).
    [getDirtySubset]
  )

  useSettingsLoad({
    themeRef,
    latestSettingsObjects,
    resetDirty,
    hasUnsavedChanges: dirtyTracking.hasUnsavedChanges,
    getBaseline: dirtyTracking.getBaseline,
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
  })

  useEffect(() => {
    onDirtyChange?.(isDirty)
  }, [isDirty, onDirtyChange])

  // Mirror the renderer's pending minimize-to-tray preference to the main
  // process so the window close handler honours unsaved toggle changes
  // (Closes #387). When dirty we forward the in-flight value; otherwise we
  // clear the pending preference so main falls back to the persisted setting.
  // Forward the EFFECTIVE intent: with the tray icon turned off there is no
  // tray to minimize to, so an unsaved `showTrayIcon: false` must make the
  // pending minimize preference false too — otherwise the close dialog enters
  // minimize mode and "Save & Minimize" would hide the only window with no tray
  // left to restore it (#391).
  useEffect(() => {
    if (loading) return
    void setPendingMinimizeToTray(isDirty ? minimizeToTray && showTrayIcon : null)
  }, [isDirty, loading, minimizeToTray, showTrayIcon])

  const handleAccentChange = useCallback(
    (presetHex: string) => {
      setAccentPreset(presetHex)
      if (presetHex !== 'custom') {
        setIsCustomColor(false)
        theme.setAccentPreset(presetHex)
      } else {
        setIsCustomColor(true)
        theme.setAccentPreset(presetHex)
      }
    },
    [theme, setAccentPreset, setIsCustomColor]
  )

  const handleCustomColorChange = useCallback(
    (hex: string) => {
      setAccentCustom(hex)
      theme.setAccentCustom(hex)
    },
    [theme, setAccentCustom]
  )

  const handleAccentBgTintChange = useCallback(
    (checked: boolean) => {
      setAccentBgTint(checked)
      theme.setAccentBgTint(checked)
    },
    [theme, setAccentBgTint]
  )

  const handleThemeModeChange = useCallback(
    (mode: ThemeMode) => {
      setThemeMode(mode)
      theme.setThemeMode(mode)
    },
    [theme, setThemeMode]
  )

  const handleZoomFactorChange = useCallback(
    (factor: number) => {
      setZoomFactor(factor)
      setZoom(factor)
    },
    [setZoomFactor]
  )

  // Unlike the other eager-apply handlers here, this one only moves renderer
  // state: the OS write happens in `save-settings` (#676). Every other eager
  // side effect on this screen lives in the main process and dies with it, so
  // Discard reverting renderer state is enough. An HKCU Run entry is not: it
  // outlives a crash or a power loss between the toggle and the Discard, so
  // applying it before the user has committed makes the registry disagree with
  // both the UI and the store until the next app start repairs it.
  const handleStartWithWindowsChange = useCallback(
    (checked: boolean) => {
      setStartWithWindows(checked)
    },
    [setStartWithWindows]
  )

  const handleBrowse = useCallback(
    async (key: string, isGame: boolean) => {
      const result = (await browsePath(key)) as {
        filePath: string
        inputId: string
      }
      if (result && result.filePath) {
        if (isGame) {
          updateSettingsObject('gamePaths', setGamePaths, (prev) => ({
            ...prev,
            [key]: result.filePath
          }))
        } else {
          updateSettingsObject('appPaths', setAppPaths, (prev) => ({
            ...prev,
            [key]: result.filePath
          }))
          const icon = await getFileIcon(result.filePath)
          if (icon) {
            setAppIcons((prev) => ({ ...prev, [key]: icon }))
            setIconLoadErrors((prev) => {
              const next = new Set(prev)
              next.delete(key)
              return next
            })
          } else {
            // The new exe has no extractable icon — drop any stale icon from a
            // previous Browse pick on this slot so the initial-letter fallback
            // renders instead of the old app's icon bleeding through (#428).
            setAppIcons((prev) => {
              if (!(key in prev)) return prev
              const next = { ...prev }
              delete next[key]
              return next
            })
            setIconLoadErrors((prev) => {
              if (!prev.has(key)) return prev
              const next = new Set(prev)
              next.delete(key)
              return next
            })
          }
        }
      }
    },
    [updateSettingsObject, setGamePaths, setAppPaths, setAppIcons, setIconLoadErrors]
  )

  const handleGamePathChange = useCallback(
    (key: string, path: string) => {
      updateSettingsObject('gamePaths', setGamePaths, (prev) => ({ ...prev, [key]: path }))
    },
    [updateSettingsObject, setGamePaths]
  )

  const handleAppPathChange = useCallback(
    (key: string, path: string) => {
      updateSettingsObject('appPaths', setAppPaths, (prev) => ({ ...prev, [key]: path }))
      // Drop the cached icon when the path is cleared so the initial-letter
      // fallback renders instead of a stale icon from the previous executable.
      if (!path) {
        setAppIcons((prev) => {
          const next = { ...prev }
          delete next[key]
          return next
        })
      }
    },
    [updateSettingsObject, setAppPaths, setAppIcons]
  )

  const handleAppNameChange = useCallback(
    (key: string, name: string) => {
      updateSettingsObject('appNames', setAppNames, (prev) => ({ ...prev, [key]: name }))
    },
    [updateSettingsObject, setAppNames]
  )

  const handleAppArgsChange = useCallback(
    (key: string, args: string) => {
      updateSettingsObject('appArgs', setAppArgs, (prev) => ({ ...prev, [key]: args }))
    },
    [updateSettingsObject, setAppArgs]
  )

  const handleIconLoadError = useCallback(
    (key: string) => {
      setIconLoadErrors((prev) => new Set([...prev, key]))
    },
    [setIconLoadErrors]
  )

  const { handleAddCustomSlot, handleRemoveCustomSlot, customSlotRemoveDialog } = useCustomSlots({
    appNames,
    appPaths,
    customSlots,
    notify,
    updateSettingsObject,
    setAppPaths,
    setAppNames,
    setAppArgs,
    setAppIcons,
    setIconLoadErrors,
    setProfiles,
    setCustomSlots
  })

  const {
    exportingConfig,
    importingConfig,
    handleExportConfig,
    handleImportConfig,
    configImportDialogs
  } = useConfigIO({ notify, onConfigImported })

  const readyHints = useReadyHintsState()
  const { handleSave } = useSettingsSave({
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
    profilesChanged: getDirtySubset(['profiles']),
    getBaseline: dirtyTracking.getBaseline,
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
    onReadyHints: readyHints.set
  })

  const utilities = useMemo(() => getUtilities(customSlots), [customSlots])

  const appearanceValue: AppearanceContextValue = useMemo(
    () => ({
      accentPreset,
      accentCustom,
      accentBgTint,
      themeMode,
      focusActiveTitle,
      zoomFactor,
      isCustomColor,
      onAccentChange: handleAccentChange,
      onCustomColorChange: handleCustomColorChange,
      onAccentBgTintChange: handleAccentBgTintChange,
      onThemeModeChange: handleThemeModeChange,
      onFocusActiveTitleChange: setFocusActiveTitle,
      onZoomFactorChange: handleZoomFactorChange
    }),
    [
      accentPreset,
      accentCustom,
      accentBgTint,
      themeMode,
      focusActiveTitle,
      zoomFactor,
      isCustomColor,
      handleAccentChange,
      handleCustomColorChange,
      handleAccentBgTintChange,
      handleThemeModeChange,
      handleZoomFactorChange,
      setFocusActiveTitle
    ]
  )

  const appsValue: AppsContextValue = useMemo(
    () => ({
      appPaths,
      appNames,
      appArgs,
      appIcons,
      utilityIcons,
      iconLoadErrors,
      customSlots,
      utilities,
      profiles,
      onBrowse: handleBrowse,
      onAppNameChange: handleAppNameChange,
      onAppPathChange: handleAppPathChange,
      onAppArgsChange: handleAppArgsChange,
      onIconLoadError: handleIconLoadError,
      onAddCustomSlot: handleAddCustomSlot,
      onRemoveCustomSlot: handleRemoveCustomSlot
    }),
    [
      appPaths,
      appNames,
      appArgs,
      appIcons,
      utilityIcons,
      iconLoadErrors,
      customSlots,
      utilities,
      profiles,
      handleBrowse,
      handleAppNameChange,
      handleAppPathChange,
      handleAppArgsChange,
      handleIconLoadError,
      handleAddCustomSlot,
      handleRemoveCustomSlot
    ]
  )

  const gamesValue: GamesContextValue = useMemo(
    () => ({
      gamePaths,
      gameIcons,
      onBrowse: handleBrowse,
      onGamePathChange: handleGamePathChange
    }),
    [gamePaths, gameIcons, handleBrowse, handleGamePathChange]
  )

  const behaviorValue: BehaviorContextValue = useMemo(
    () => ({
      startWithWindows,
      startMinimized,
      minimizeToTray,
      showTrayIcon,
      gracefulCloseEnabled,
      launchDelayMs,
      onStartWithWindowsChange: handleStartWithWindowsChange,
      onStartMinimizedChange: setStartMinimized,
      onMinimizeToTrayChange: setMinimizeToTray,
      onShowTrayIconChange: setShowTrayIcon,
      onGracefulCloseEnabledChange: setGracefulCloseEnabled,
      onLaunchDelayMsChange: setLaunchDelayMs
    }),
    [
      startWithWindows,
      startMinimized,
      minimizeToTray,
      showTrayIcon,
      gracefulCloseEnabled,
      launchDelayMs,
      handleStartWithWindowsChange,
      setStartMinimized,
      setMinimizeToTray,
      setShowTrayIcon,
      setGracefulCloseEnabled,
      setLaunchDelayMs
    ]
  )

  const settingsMetaValue: SettingsMetaContextValue = useMemo(
    () => ({
      loading,
      isDirty,
      dirtySections,
      saveSettings: handleSave,
      exportingConfig,
      importingConfig,
      autoCheckUpdates,
      onExportConfig: handleExportConfig,
      onImportConfig: handleImportConfig,
      onAutoCheckUpdatesChange: setAutoCheckUpdates
    }),
    [
      loading,
      isDirty,
      dirtySections,
      autoCheckUpdates,
      exportingConfig,
      importingConfig,
      handleExportConfig,
      handleImportConfig,
      handleSave,
      setAutoCheckUpdates
    ]
  )

  return (
    <SettingsMetaContext.Provider value={settingsMetaValue}>
      <AppearanceContext.Provider value={appearanceValue}>
        <BehaviorContext.Provider value={behaviorValue}>
          <GamesContext.Provider value={gamesValue}>
            <AppsContext.Provider value={appsValue}>
              <ReadyHintsContext.Provider value={readyHints.value}>
                {children}
              </ReadyHintsContext.Provider>
              {customSlotRemoveDialog}
              {configImportDialogs}
            </AppsContext.Provider>
          </GamesContext.Provider>
        </BehaviorContext.Provider>
      </AppearanceContext.Provider>
    </SettingsMetaContext.Provider>
  )
}
