import {
  useCallback,
  useEffect,
  useState,
  useMemo,
  type Dispatch,
  type DragEvent,
  type SetStateAction
} from 'react'
import { useDirtyTracking } from './useDirtyTracking'
import {
  GAMES,
  getActiveGameProfile,
  getUtilities,
  normalizeGameProfileSet,
  normalizeProfileUtilities,
  type GamePosition,
  type ProfileUtility,
  type Profiles,
  type Utility
} from '../lib/config'
import { useNotify } from '../components/Notify'
import { getSettings, getProfiles, saveProfile } from '../lib/store'
import { getFileIcon, browsePath, launchProfile } from '../lib/electron'
import { useAppsSettings } from '../components/settings/AppsContext'
import { syncProfileUtilitiesWithSettings } from '../lib/profileEditorSettingsSync'
import { formatSkippedLaunchEntries } from '../lib/skippedLaunchEntries'
import { getProfileSavedToast } from '../lib/secondaryCompanionOverlap'
import { getExePathRejectReason } from '../../../shared/path'
import { toProfileUtility } from '../../../shared/domain/profileUtility'
import {
  MAX_LAUNCH_ARGS_LENGTH,
  getLaunchArgsRejectReason,
  normalizeLaunchArgs
} from '../../../shared/launchArgs'

type LaunchReply = Awaited<ReturnType<typeof launchProfile>>

export interface ProfileEditorProps {
  gameKey: string
  activeProfileId: string
  onProfilesChanged: () => Promise<unknown>
  onClose: () => void
  onCreateProfile?: () => void
  // Signals the parent that the active profile was deliberately kept (saved,
  // launched, or deleted) so a freshly-created "+" profile is no longer a
  // discard-on-close candidate (#453).
  onProfileCommitted?: () => void
  // Awaited by the app-level discard pipeline after the editor closes, so the
  // owner can finish async cleanup (delete a pending "+" profile) before the
  // caller remounts views that reload from the store (#478).
  onDiscarded?: () => Promise<void> | void
  // A discard that keeps the editor open (the sticky bar's Discard, #951):
  // the owner remounts the editor so it reloads the stored profile.
  onReverted?: () => void
  // Fires once the stored profile has loaded and the editor renders. It is
  // empty until then, so a scroll that needs the editor's height waits for it.
  onLoaded?: () => void
  onLaunchRequest?: (handleLaunch: () => void) => void
  // The profile on screen is a "+" profile nobody has kept yet: unsaved work
  // with no field changed (#980).
  isProvisional?: boolean
  // The row is switching away from this profile: the editor does not close
  // until the switch ends, since the switch's commit would discard any close
  // dialog opened meanwhile (#924).
  isSwitching?: boolean
  // Runs the editor's launch under the row's launch lock, which holds it for
  // main's settle window afterwards (#875). Without one the launch just runs.
  runLaunch?: (launch: () => Promise<LaunchReply>) => Promise<LaunchReply>
  // What the row's profile switch would be told right now, or null when it may
  // go ahead: the launch lock is free, or the row has nothing running and the
  // lock is another game's (#875 decision 9, item 4). Asked before a delete,
  // which makes another profile active and so is a switch too (#843). Without
  // one nothing is refused here, and main still refuses a delete while this
  // game launches.
  getLaunchRefusal?: () => string | null
}

export interface UseProfileEditorResult {
  loading: boolean
  appPaths: Record<string, string>
  appNames: Record<string, string>
  profileName: string
  setProfileName: Dispatch<SetStateAction<string>>
  profileCount: number
  dragUtilityId: string | null
  dropTarget: { id: string; placement: 'before' | 'after' } | null
  launchAutomatically: boolean
  setLaunchAutomatically: Dispatch<SetStateAction<boolean>>
  gameArgs: string
  setGameArgs: Dispatch<SetStateAction<string>>
  gamePosition: GamePosition
  setGamePosition: Dispatch<SetStateAction<GamePosition>>
  trackingEnabled: boolean
  setTrackingEnabled: Dispatch<SetStateAction<boolean>>
  closeAppsOnGameExit: boolean
  setCloseAppsOnGameExit: Dispatch<SetStateAction<boolean>>
  killControlsEnabled: boolean
  setKillControlsEnabled: Dispatch<SetStateAction<boolean>>
  relaunchControlsEnabled: boolean
  setRelaunchControlsEnabled: Dispatch<SetStateAction<boolean>>
  trackedProcessPaths: string[]
  appIconCache: Record<string, string>
  // Bundled curated icons for built-ins that ship one, keyed by utility key.
  // Resolved once by useSettingsLoad (get-asset-data) and read from
  // AppsContext — NOT re-read from disk here. Preferred over the
  // shell-extracted appIconCache entry (bundled-first, #727).
  utilityIcons: Record<string, string>
  failedIcons: Record<string, boolean>
  setFailedIcons: Dispatch<SetStateAction<Record<string, boolean>>>
  fetchingIcons: boolean
  showConfirm: boolean
  setShowConfirm: Dispatch<SetStateAction<boolean>>
  showNewProfileConfirm: boolean
  setShowNewProfileConfirm: Dispatch<SetStateAction<boolean>>
  showLaunchConfirm: boolean
  setShowLaunchConfirm: Dispatch<SetStateAction<boolean>>
  profileDeleteConfirm: { profileId: string; profileName: string } | null
  setProfileDeleteConfirm: Dispatch<
    SetStateAction<{ profileId: string; profileName: string } | null>
  >
  setDragUtilityId: Dispatch<SetStateAction<string | null>>
  setDropTarget: Dispatch<SetStateAction<{ id: string; placement: 'before' | 'after' } | null>>
  /** Unsaved work: field edits, or a "+" profile not kept yet (#980). */
  isDirty: boolean
  /**
   * Field edits only. Launching and switching away keep a "+" profile on
   * purpose (#453), so they ask about these and not about the profile.
   */
  hasEdits: boolean
  handleCloseAttempt: () => void
  handleCreateProfileAttempt: () => void
  handleToggleUtility: (key: string) => void
  moveEnabledUtility: (draggedId: string, targetId: string, placement: 'before' | 'after') => void
  startUtilityDrag: (event: DragEvent<HTMLDivElement>, utilityKey: string) => void
  handleAddTrackedProcess: () => void
  handleBrowseTrackedProcess: (index: number) => Promise<void>
  handleRemoveTrackedProcess: (index: number) => void
  handleTrackedProcessPathChange: (index: number, value: string) => void
  handleIconFailed: (utilityKey: string) => void
  handleLaunch: () => Promise<void>
  handleDiscardAndLaunch: () => void
  handleSave: (shouldLaunch?: boolean) => Promise<boolean>
  handleSaveOnly: () => Promise<boolean>
  handleDeleteProfile: () => Promise<void>
  confirmDeleteProfile: () => Promise<void>
  utilityByKey: Map<string, Utility>
  availableUtilities: Utility[]
  enabledUtilityEntries: ProfileUtility[]
  disabledUtilityEntries: ProfileUtility[]
}

export function useProfileEditor({
  gameKey,
  activeProfileId,
  onProfilesChanged,
  onClose,
  onCreateProfile,
  onProfileCommitted,
  onLaunchRequest,
  runLaunch,
  getLaunchRefusal,
  isProvisional = false,
  isSwitching = false
}: ProfileEditorProps): UseProfileEditorResult {
  const { notify } = useNotify()
  const {
    appPaths: settingsAppPaths,
    appNames: settingsAppNames,
    customSlots: settingsCustomSlots,
    utilityIcons
  } = useAppsSettings()
  const [loading, setLoading] = useState(true)
  const [appPaths, setAppPaths] = useState<Record<string, string>>({})
  const [appNames, setAppNames] = useState<Record<string, string>>({})
  const [utilities, setUtilities] = useState<Utility[]>(() => getUtilities(1))
  const [profileName, setProfileName] = useState('Default')
  const [profileCount, setProfileCount] = useState(1)
  const [profileUtilities, setProfileUtilities] = useState<ProfileUtility[]>([])
  const [dragUtilityId, setDragUtilityId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{
    id: string
    placement: 'before' | 'after'
  } | null>(null)
  const [launchAutomatically, setLaunchAutomatically] = useState(true)
  // As typed; normalized on save and for dirty tracking (#861).
  const [gameArgs, setGameArgs] = useState('')
  const [gamePosition, setGamePosition] = useState<GamePosition>('first')
  const [trackingEnabled, setTrackingEnabled] = useState(true)
  // Default OFF, unlike every other profile toggle: this one closes the user's
  // apps, so it has to be asked for (#204).
  const [closeAppsOnGameExit, setCloseAppsOnGameExit] = useState(false)
  // Default ON (see useGameProfile getProfileState / #590); the load below uses
  // the same `!== false` rule so only an explicit opt-out reads as off.
  const [killControlsEnabled, setKillControlsEnabled] = useState(true)
  const [relaunchControlsEnabled, setRelaunchControlsEnabled] = useState(true)
  const [trackedProcessPaths, setTrackedProcessPaths] = useState<string[]>([])
  const [appIconCache, setAppIconCache] = useState<Record<string, string>>({})
  const [failedIcons, setFailedIcons] = useState<Record<string, boolean>>({})
  const [fetchingIcons, setFetchingIcons] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [showNewProfileConfirm, setShowNewProfileConfirm] = useState(false)
  const [showLaunchConfirm, setShowLaunchConfirm] = useState(false)
  const [profileDeleteConfirm, setProfileDeleteConfirm] = useState<{
    profileId: string
    profileName: string
  } | null>(null)

  useEffect(() => {
    async function loadData() {
      setLoading(true)
      // Settings and profiles are fetched in parallel; settings are needed to
      // resolve the active utility list before normalising the profile utilities.
      const [settings, allProfiles] = await Promise.all([getSettings(), getProfiles()])
      const paths = settings.appPaths
      const names = settings.appNames
      const savedCustomSlots = settings.customSlots
      const profileSet = normalizeGameProfileSet(
        allProfiles[gameKey] as Profiles[string] | undefined
      )
      const profile =
        profileSet.profiles.find((entry) => entry.id === activeProfileId) ||
        getActiveGameProfile(profileSet)
      const { utilities: resolvedUtilities } = syncProfileUtilitiesWithSettings(
        Array.isArray(profile.utilities) ? profile.utilities : [],
        savedCustomSlots,
        paths,
        names
      )

      setAppPaths(paths)
      setAppNames(names)
      setUtilities(resolvedUtilities)
      setProfileName(profile.name)
      setProfileCount(profileSet.profiles.length)

      setProfileUtilities(normalizeProfileUtilities(profile, resolvedUtilities))
      // Default auto-launch to true unless explicitly disabled
      setLaunchAutomatically(profile.launchAutomatically !== false)
      setGameArgs(typeof profile.gameArgs === 'string' ? profile.gameArgs : '')
      // Anything other than an explicit 'last' means game-first (#471)
      setGamePosition(profile.gamePosition === 'last' ? 'last' : 'first')
      setTrackingEnabled(profile.trackingEnabled !== false)
      // `=== true`, not the `!== false` its neighbours use: an unset value has
      // to read as off.
      setCloseAppsOnGameExit(profile.closeAppsOnGameExit === true)
      setKillControlsEnabled(profile.killControlsEnabled !== false)
      setRelaunchControlsEnabled(profile.relaunchControlsEnabled !== false)
      setTrackedProcessPaths(
        Array.isArray(profile.trackedProcessPaths) ? profile.trackedProcessPaths : []
      )
      setLoading(false)

      // Fetch icons for all configured app paths
      setFetchingIcons(true)
      const cache: Record<string, string> = {}
      try {
        await Promise.all(
          Object.values(paths)
            .filter((path): path is string => Boolean(path))
            .map(async (path) => {
              const icon = await getFileIcon(path)
              if (icon) {
                cache[path.toLowerCase()] = icon
              }
            })
        )
      } finally {
        setAppIconCache(cache)
        setFetchingIcons(false)
      }
    }

    loadData()
  }, [gameKey, activeProfileId])

  useEffect(() => {
    // Live-sync: when the user changes app paths/names/custom-slots in Settings
    // while the editor is open, reconcile the utility list and preserve the
    // current enabled/order state. syncProfileUtilitiesWithSettings is called
    // twice intentionally: once with [] to get the updated Utility[] reference,
    // then inside the setState updater (with the current profileUtilities) to
    // merge the live editor choices with the new utility list.
    const { utilities: resolvedUtilities } = syncProfileUtilitiesWithSettings(
      [],
      settingsCustomSlots,
      settingsAppPaths,
      settingsAppNames
    )

    setAppPaths(settingsAppPaths)
    setAppNames(settingsAppNames)
    setUtilities(resolvedUtilities)
    setProfileUtilities(
      (currentUtilities) =>
        syncProfileUtilitiesWithSettings(
          currentUtilities,
          settingsCustomSlots,
          settingsAppPaths,
          settingsAppNames
        ).profileUtilities
    )
  }, [settingsAppNames, settingsAppPaths, settingsCustomSlots])

  const currentProfileState = useMemo(
    () => ({
      profileName,
      // Normalise for value-equality dirty tracking (#438):
      // enabled utilities keep their user-defined launch order;
      // disabled utilities are sorted by id so that toggling a utility
      // off and back on (which changes its array position) doesn't leave
      // a spurious dirty=true when the enabled/disabled state is identical
      // to the last-saved snapshot.
      // Entries go through toProfileUtility so a change of group (#987) is an
      // edit too, once the editor has a control for it.
      profileUtilities: [
        ...profileUtilities.filter((u) => u.enabled).map(toProfileUtility),
        ...profileUtilities
          .filter((u) => !u.enabled)
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(toProfileUtility)
      ],
      launchAutomatically,
      // Normalized, so a trailing space typed and deleted again reads clean.
      gameArgs: normalizeLaunchArgs(gameArgs),
      gamePosition,
      trackingEnabled,
      closeAppsOnGameExit,
      killControlsEnabled,
      relaunchControlsEnabled,
      trackedProcessPaths
    }),
    [
      profileName,
      profileUtilities,
      launchAutomatically,
      gameArgs,
      gamePosition,
      trackingEnabled,
      closeAppsOnGameExit,
      killControlsEnabled,
      relaunchControlsEnabled,
      trackedProcessPaths
    ]
  )

  const { isDirty: hasEdits, resetDirty } = useDirtyTracking(currentProfileState, loading)
  // Not while loading: a Save then would write the editor's empty defaults.
  const isDirty = hasEdits || (isProvisional && !loading)

  const handleCloseAttempt = useCallback(() => {
    if (isSwitching) return
    if (isDirty) {
      setShowConfirm(true)
    } else {
      onClose()
    }
  }, [isDirty, isSwitching, onClose])

  // Invoked by the "+" (New Profile) button in ProfileNameSection.
  // If the editor has unsaved changes we show a dedicated confirm dialog first
  // (separate from the close-confirm) so the user can save or discard before
  // the active profile switches to the new one. Only fires if onCreateProfile
  // is provided by the parent (GameRow).
  const handleCreateProfileAttempt = useCallback(() => {
    if (!onCreateProfile) {
      return
    }
    if (isDirty) {
      setShowNewProfileConfirm(true)
    } else {
      onCreateProfile()
    }
  }, [isDirty, onCreateProfile])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !showLaunchConfirm &&
        !profileDeleteConfirm &&
        !showNewProfileConfirm
      ) {
        handleCloseAttempt()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleCloseAttempt, showLaunchConfirm, profileDeleteConfirm, showNewProfileConfirm])

  const handleToggleUtility = (key: string) => {
    setProfileUtilities((currentUtilities) => {
      const currentEntry = currentUtilities.find((entry) => entry.id === key)

      if (!currentEntry) {
        return currentUtilities
      }

      const toggledEntry = { ...currentEntry, enabled: !currentEntry.enabled }
      const remainingEntries = currentUtilities.filter((entry) => entry.id !== key)

      if (toggledEntry.enabled) {
        // Insert newly-enabled utility after the last currently-enabled entry so
        // it appears at the bottom of the enabled section rather than at the
        // very end of the list (which would place it below disabled utilities).
        const lastEnabledIndex = remainingEntries.reduce(
          (latestIndex, entry, index) => (entry.enabled ? index : latestIndex),
          -1
        )

        return [
          ...remainingEntries.slice(0, lastEnabledIndex + 1),
          toggledEntry,
          ...remainingEntries.slice(lastEnabledIndex + 1)
        ]
      }

      // Disabled utilities are appended at the end so their relative order
      // doesn't matter for the dirty-tracking normalisation in currentProfileState.
      return [...remainingEntries, toggledEntry]
    })
  }

  const moveEnabledUtility = (
    draggedId: string,
    targetId: string,
    placement: 'before' | 'after'
  ) => {
    if (draggedId === targetId) {
      return
    }

    setProfileUtilities((currentUtilities) => {
      const enabledEntries = currentUtilities.filter((entry) => entry.enabled)
      const disabledEntries = currentUtilities.filter((entry) => !entry.enabled)
      const fromIndex = enabledEntries.findIndex((entry) => entry.id === draggedId)
      const toIndex = enabledEntries.findIndex((entry) => entry.id === targetId)

      if (fromIndex === -1 || toIndex === -1) {
        return currentUtilities
      }

      const nextEnabledEntries = [...enabledEntries]
      const [movedEntry] = nextEnabledEntries.splice(fromIndex, 1)
      const targetIndexAfterRemoval = nextEnabledEntries.findIndex((entry) => entry.id === targetId)

      if (targetIndexAfterRemoval === -1) {
        return currentUtilities
      }

      nextEnabledEntries.splice(
        placement === 'after' ? targetIndexAfterRemoval + 1 : targetIndexAfterRemoval,
        0,
        movedEntry
      )

      return [...nextEnabledEntries, ...disabledEntries]
    })
  }

  const startUtilityDrag = (event: DragEvent<HTMLDivElement>, utilityKey: string) => {
    const target = event.target instanceof HTMLElement ? event.target : null

    // Elements marked data-no-row-drag="true" (e.g. toggle switches, path
    // inputs) must not initiate a drag even though the drag handle wraps them.
    if (target?.closest('[data-no-row-drag="true"]')) {
      event.preventDefault()
      return
    }

    setDragUtilityId(utilityKey)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', utilityKey)
  }

  const handleAddTrackedProcess = () => {
    setTrackedProcessPaths((prev) => [...prev, ''])
  }

  const handleBrowseTrackedProcess = async (index: number) => {
    const result = await browsePath(`${gameKey}-tracked-${index}`)

    if (result.filePath) {
      setTrackedProcessPaths((prev) =>
        prev.map((current, currentIndex) =>
          currentIndex === index ? result.filePath || current : current
        )
      )
    }
  }

  const handleRemoveTrackedProcess = (index: number) => {
    setTrackedProcessPaths((prev) => prev.filter((_, currentIndex) => currentIndex !== index))
  }

  // Typed or pasted, as opposed to Browse (#890). Stored as typed: quote
  // stripping for a "Copy as path" value is the store's job on save (#859),
  // and doing it here as well would be a second copy of that rule.
  const handleTrackedProcessPathChange = (index: number, value: string) => {
    setTrackedProcessPaths((prev) =>
      prev.map((current, currentIndex) => (currentIndex === index ? value : current))
    )
  }

  // A secondary that is also one of this profile's enabled companions is saved,
  // but named in the toast: it is treated as the game, so auto-close waits for
  // it and Close Apps leaves it running (#932, point 3).
  const notifyProfileSaved = () => {
    const toast = getProfileSavedToast(trackedProcessPaths, profileUtilities, appPaths)
    notify(toast.message, toast.type, toast.duration)
  }

  // The store's sanitizer DROPS a secondary executable it rejects and reports
  // nothing back, so once the field takes typed input an in-place edit of a
  // working path to, say, a .txt would toast "Profile saved!" and erase the
  // working path from disk: the #806 shape, one screen over. Refuse here, with
  // the rule main would apply, so nothing is written and the value stays on
  // screen to be corrected. Blank rows are not entries; they are filtered out
  // at save, as before. Wording matches the settings save bar (#669).
  //
  // Game arguments get the same treatment for the same reason (#861): the
  // sanitizer drops a rejected value and `save-profile` says nothing.
  const getSaveRefusal = (): string | null => {
    const rejected = trackedProcessPaths.flatMap((processPath, index) => {
      if (processPath.trim().length === 0) return []
      const reason = getExePathRejectReason(processPath)
      if (!reason) return []
      const detail = reason === 'too-long' ? 'path is too long' : 'must be an .exe path'
      return [`Secondary executable ${index + 1} (${detail})`]
    })
    const gameArgsReason = getLaunchArgsRejectReason(gameArgs)
    if (gameArgsReason) {
      const detail =
        gameArgsReason === 'too-long'
          ? `longer than ${MAX_LAUNCH_ARGS_LENGTH} characters`
          : 'contain an invisible character'
      rejected.push(`Game launch arguments (${detail})`)
    }

    return rejected.length > 0 ? `Not saved: ${rejected.join(', ')}` : null
  }

  const executeLaunch = useCallback(async () => {
    setShowLaunchConfirm(false)
    onProfileCommitted?.()
    onClose()
    try {
      const launch = () => launchProfile(gameKey)
      const result = await (runLaunch ? runLaunch(launch) : launch())

      // A kill (Close Apps) mid-sequence stopped the loop before it spawned
      // everything (#670) — neither a success nor a failure, so it gets its
      // own toast rather than the error/success branches below.
      if (result.cancelled) {
        notify(result.message || 'Launch cancelled: closed apps instead.', 'warn')
      } else if (!result.success) {
        const failedSkippedDetail =
          result.skipped && result.skipped.length > 0
            ? ` ${formatSkippedLaunchEntries(result.skipped, {
                gameKey,
                gameName: GAMES.find((game) => game.key === gameKey)?.name ?? gameKey,
                appNames,
                utilities
              })}`
            : ''
        notify(`${result.error || 'Failed to launch profile'}${failedSkippedDetail}`, 'error')
      } else {
        // A moved/deleted exe is filtered out before spawn but must not read
        // as a plain success (#639) — surface it as a warning naming what was
        // skipped, alongside any elevated-launch warning.
        const launchWarnings: string[] = []
        if (result.skipped && result.skipped.length > 0) {
          launchWarnings.push(
            formatSkippedLaunchEntries(result.skipped, {
              gameKey,
              gameName: GAMES.find((game) => game.key === gameKey)?.name ?? gameKey,
              appNames,
              utilities
            })
          )
        }
        if (result.warning) {
          launchWarnings.push(result.warning)
        }
        if (launchWarnings.length > 0 && result.message) {
          launchWarnings.push(result.message)
        }
        const launchWarning = launchWarnings.length > 0 ? launchWarnings.join(' ') : undefined
        notify(
          launchWarning || result.message || 'Launching profile',
          launchWarning ? 'warn' : 'success',
          // Longer, more informative warning (names what was skipped) — keep it
          // up as long as the row-level launch toasts do.
          launchWarning ? 5000 : undefined
        )
      }
    } catch (err) {
      notify('Failed to launch profile', 'error')
      console.error(err)
    }
  }, [
    appNames,
    gameKey,
    notify,
    onClose,
    onProfileCommitted,
    runLaunch,
    setShowLaunchConfirm,
    utilities
  ])

  const handleLaunch = useCallback(async () => {
    if (hasEdits) {
      setShowLaunchConfirm(true)
    } else {
      await executeLaunch()
    }
  }, [hasEdits, executeLaunch, setShowLaunchConfirm])

  // The one write behind both save paths. They used to build the profile twice,
  // which is how a new field gets saved by one and silently lost by the other
  // (#861 adds `gameArgs`).
  const persistProfile = async (): Promise<boolean> => {
    const saveRefusal = getSaveRefusal()
    if (saveRefusal) {
      notify(saveRefusal, 'warn')
      return false
    }
    try {
      // Re-read the store and surgically replace only the edited profile.
      // Sibling profiles are preserved exactly as stored — this prevents a
      // data-loss race where another GameRow's save would overwrite profiles
      // that this editor hasn't loaded.
      const allProfiles = await getProfiles()
      const profileSet = normalizeGameProfileSet(
        allProfiles[gameKey] as Profiles[string] | undefined
      )
      const activeProfile =
        profileSet.profiles.find((profile) => profile.id === activeProfileId) ||
        getActiveGameProfile(profileSet)
      const normalizedProfileName = profileName.trim() || activeProfile.name

      const updatedProfile = {
        ...activeProfile,
        name: normalizedProfileName,
        // Every field of each entry, `startWhen` included (#987).
        utilities: profileUtilities.map(toProfileUtility),
        launchAutomatically,
        // Written even when empty: the spread above would otherwise bring the
        // stored value back after the user cleared the field. The store drops
        // an empty one.
        gameArgs: normalizeLaunchArgs(gameArgs),
        gamePosition,
        trackingEnabled,
        closeAppsOnGameExit,
        killControlsEnabled,
        relaunchControlsEnabled,
        trackedProcessPaths: trackedProcessPaths.filter(
          (processPath) => processPath.trim().length > 0
        )
      }

      const saved = await saveProfile(gameKey, {
        activeProfileId: updatedProfile.id,
        profiles: profileSet.profiles.map((profile) =>
          profile.id === updatedProfile.id ? updatedProfile : profile
        )
      })
      // Main refuses a save that makes this profile active again while the game
      // launches from another one, because it would stop that launch (#843).
      // Nothing was written, so the editor stays open with its edits, as on the
      // thrown save below.
      if (saved?.success === false) {
        notify(`${normalizedProfileName} was not saved. ${saved.error}`, 'warn')
        return false
      }
      await onProfilesChanged()
      resetDirty()
      onProfileCommitted?.()
      notifyProfileSaved()
      return true
    } catch (err) {
      console.error('Failed to save profile', err)
      notify('Failed to save profile', 'error')
      return false
    }
  }

  const handleSave = async (shouldLaunch = false): Promise<boolean> => {
    if (shouldLaunch) setShowLaunchConfirm(false)
    if (!(await persistProfile())) {
      return false
    }

    if (shouldLaunch) {
      executeLaunch()
    } else {
      onClose()
    }
    return true
  }

  // Saves the current profile without closing the editor. Used by the
  // "Save & Create New" path so the editor can stay open and reload onto
  // the newly created profile.
  const handleSaveOnly = persistProfile

  const handleDiscardAndLaunch = () => {
    executeLaunch()
  }

  const handleDeleteProfile = async () => {
    const allProfiles = await getProfiles()
    const profileSet = normalizeGameProfileSet(allProfiles[gameKey] as Profiles[string] | undefined)
    const activeProfile =
      profileSet.profiles.find((profile) => profile.id === activeProfileId) ||
      getActiveGameProfile(profileSet)

    if (profileSet.profiles.length <= 1) {
      notify('At least one profile is required', 'warn')
      return
    }

    // Before the confirmation, so the user is not asked about a delete that is
    // going to be refused (#843). Asked after the read above, so it is the lock
    // as it is when the dialog would open.
    const launchRefusal = getLaunchRefusal?.()
    if (launchRefusal) {
      notify(`${activeProfile.name} was not deleted. ${launchRefusal}`, 'warn')
      return
    }

    setProfileDeleteConfirm({ profileId: activeProfile.id, profileName: activeProfile.name })
  }

  const confirmDeleteProfile = async () => {
    if (!profileDeleteConfirm) {
      return
    }

    const allProfiles = await getProfiles()
    const profileSet = normalizeGameProfileSet(allProfiles[gameKey] as Profiles[string] | undefined)
    const activeProfile = profileSet.profiles.find(
      (profile) => profile.id === profileDeleteConfirm.profileId
    )

    if (!activeProfile || profileSet.profiles.length <= 1) {
      setProfileDeleteConfirm(null)
      return
    }

    const nextProfiles = profileSet.profiles.filter((profile) => profile.id !== activeProfile.id)

    const deleted = await saveProfile(gameKey, {
      activeProfileId: nextProfiles[0].id,
      profiles: nextProfiles
    })
    setProfileDeleteConfirm(null)
    // Main refuses it while the game launches, which the check before the
    // confirmation cannot rule out: its lock is renderer state that a reload or
    // a list remount resets (#843). And while the game's profile switch is
    // still finishing, since the delete puts another profile in place (#840).
    // Nothing was deleted.
    if (deleted?.success === false) {
      notify(`${activeProfile.name} was not deleted. ${deleted.error}`, 'warn')
      return
    }
    await onProfilesChanged()
    notify('Profile deleted', 'warn', 2500)
    onProfileCommitted?.()
    onClose()
  }

  useEffect(() => {
    // Register the launch handler with the parent each time handleLaunch is
    // recreated (i.e. when isDirty changes) so the parent's click handler always
    // invokes the up-to-date version that knows whether to show the confirm dialog.
    if (onLaunchRequest) {
      onLaunchRequest(handleLaunch)
    }
  }, [onLaunchRequest, handleLaunch])

  const utilityByKey = new Map(utilities.map((utility) => [utility.key, utility]))
  // A utility is "available" only when both a Utility definition exists AND an
  // app path has been configured. Utilities without a path are not shown in the
  // editor UI — they are excluded from both the enabled and disabled lists.
  const availableUtilityEntries = profileUtilities.filter(
    (entry) => utilityByKey.has(entry.id) && appPaths[entry.id]
  )
  const enabledUtilityEntries = availableUtilityEntries.filter((entry) => entry.enabled)
  const disabledUtilityEntries = availableUtilityEntries.filter((entry) => !entry.enabled)
  const availableUtilities = availableUtilityEntries.map((entry) => utilityByKey.get(entry.id)!)

  return {
    loading,
    appPaths,
    appNames,
    profileName,
    setProfileName,
    profileCount,
    dragUtilityId,
    dropTarget,
    launchAutomatically,
    setLaunchAutomatically,
    gameArgs,
    setGameArgs,
    gamePosition,
    setGamePosition,
    trackingEnabled,
    setTrackingEnabled,
    closeAppsOnGameExit,
    setCloseAppsOnGameExit,
    killControlsEnabled,
    setKillControlsEnabled,
    relaunchControlsEnabled,
    setRelaunchControlsEnabled,
    trackedProcessPaths,
    appIconCache,
    utilityIcons,
    failedIcons,
    setFailedIcons,
    fetchingIcons,
    showConfirm,
    setShowConfirm,
    showNewProfileConfirm,
    setShowNewProfileConfirm,
    showLaunchConfirm,
    setShowLaunchConfirm,
    profileDeleteConfirm,
    setProfileDeleteConfirm,
    setDragUtilityId,
    setDropTarget,
    isDirty,
    hasEdits,
    handleCloseAttempt,
    handleCreateProfileAttempt,
    handleToggleUtility,
    moveEnabledUtility,
    startUtilityDrag,
    handleAddTrackedProcess,
    handleBrowseTrackedProcess,
    handleRemoveTrackedProcess,
    handleTrackedProcessPathChange,
    handleIconFailed: (utilityKey: string) =>
      setFailedIcons((prev) => ({ ...prev, [utilityKey]: true })),
    handleLaunch,
    handleDiscardAndLaunch,
    handleSave,
    handleSaveOnly,
    handleDeleteProfile,
    confirmDeleteProfile,
    utilityByKey,
    availableUtilities,
    enabledUtilityEntries,
    disabledUtilityEntries
  }
}
