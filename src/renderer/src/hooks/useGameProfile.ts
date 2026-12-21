import { useCallback, useEffect, useState } from 'react'
import { normalizeGameProfileSet, type GameProfileSet, type Profiles } from '../lib/config'
import { getProfiles, saveProfile, setActiveProfile as commitActiveProfile } from '../lib/store'
import { getProfileState, type ProfileState } from '../lib/profileControls'

const FOCUS_DEBOUNCE_MS = 300
const PROFILE_FOCUS_EVENT = 'simlauncher:profile-focus-reload'

/** Main's answer to a profile write: a refusal carries the sentence to show (#843). */
export type SaveProfileReply = Awaited<ReturnType<typeof saveProfile>>
/**
 * Main's answer to `set-active-profile`, plus the set it replied with, normalized.
 * `storedSet` is what is on disk after the call, so a caller describes the
 * profile it switched to as it is now, not as it read it before the switch.
 */
export type SetActiveProfileReply = Awaited<ReturnType<typeof commitActiveProfile>> & {
  storedSet?: GameProfileSet
}

// Module-level singleton: the OS 'focus' listener is registered once for the
// entire renderer lifetime and debounced, so each focus regain produces exactly
// one PROFILE_FOCUS_EVENT dispatch. NOTE: this does NOT dedupe store reads —
// every mounted useGameProfile registers its own PROFILE_FOCUS_EVENT handler, so
// the store is read once per mounted game row per focus regain.
let focusListenerActive = false
let focusDebounceTimer: ReturnType<typeof setTimeout> | undefined

// Debounce is needed because the OS can fire the window focus event multiple
// times in rapid succession (e.g. Windows switching away and back).
function ensureFocusListener() {
  if (focusListenerActive) {
    return
  }

  focusListenerActive = true
  window.addEventListener('focus', () => {
    clearTimeout(focusDebounceTimer)
    focusDebounceTimer = setTimeout(() => {
      window.dispatchEvent(new Event(PROFILE_FOCUS_EVENT))
    }, FOCUS_DEBOUNCE_MS)
  })
}

export interface UseGameProfileResult {
  profileSet: GameProfileSet
  profileState: ProfileState
  loadProfileSet: () => Promise<GameProfileSet>
  getProfileRuntimeConfig: () => Promise<GameProfileSet>
  saveProfileSet: (nextProfileSet: GameProfileSet) => Promise<SaveProfileReply>
  setActiveProfile: (profileId: string, switchClaim?: string) => Promise<SetActiveProfileReply>
}

export function useGameProfile(
  gameKey: string,
  isActive: boolean,
  activeProfileId?: string
): UseGameProfileResult {
  const [profileSet, setProfileSet] = useState<GameProfileSet>(() =>
    normalizeGameProfileSet(undefined)
  )
  // Initialize from the same helper the load path uses (getProfileState), so the
  // first render already reflects the default-ON opt-out semantics instead of a
  // hardcoded false that would briefly mismatch until the store load resolves.
  const [profileState, setProfileState] = useState<ProfileState>(() =>
    getProfileState(normalizeGameProfileSet(undefined))
  )

  const readProfileSet = useCallback(async () => {
    const profiles = await getProfiles()
    return normalizeGameProfileSet(profiles[gameKey] as Profiles[string] | undefined)
  }, [gameKey])

  const applyProfileSet = useCallback((nextProfileSet: GameProfileSet) => {
    setProfileSet(nextProfileSet)
    setProfileState(getProfileState(nextProfileSet))
  }, [])

  const loadProfileSet = useCallback(async () => {
    const nextProfileSet = await readProfileSet()
    applyProfileSet(nextProfileSet)
    return nextProfileSet
  }, [applyProfileSet, readProfileSet])

  useEffect(() => {
    let mounted = true

    async function load() {
      const nextProfileSet = await readProfileSet()

      if (!mounted) {
        return
      }

      applyProfileSet(nextProfileSet)
    }

    load()
    ensureFocusListener()
    // Re-read the store whenever the app regains focus in case an external
    // tool (or another SimLauncher window) modified the profile on disk.
    window.addEventListener(PROFILE_FOCUS_EVENT, load)

    return () => {
      mounted = false
      window.removeEventListener(PROFILE_FOCUS_EVENT, load)
    }
    // activeProfileId and isActive are included so that switching the active
    // profile or deactivating the game row re-triggers the load.
  }, [activeProfileId, applyProfileSet, isActive, readProfileSet])

  // Reads the store fresh at call time rather than returning the cached React
  // state, so callers (launch path) see any changes made after the last render.
  const getProfileRuntimeConfig = useCallback(
    async (): Promise<GameProfileSet> => readProfileSet(),
    [readProfileSet]
  )

  // Returns main's reply, because main can refuse the write: a switch away from
  // a profile while this game's launch runs would stop the whole launch (#843).
  // A refused write changed nothing on disk, so nothing changes here either,
  // and the caller says so. A consent prompt a write strands is still reported
  // by a push from main straight to the toast layer, so no caller has to know
  // that cancelling a UAC handoff is even possible (#782).
  const saveProfileSet = useCallback(
    async (nextProfileSet: GameProfileSet): Promise<SaveProfileReply> => {
      const reply = await saveProfile(gameKey, nextProfileSet)
      if (reply?.success !== false) {
        applyProfileSet(nextProfileSet)
      }
      return reply
    },
    [applyProfileSet, gameKey]
  )

  // Changes the stored active profile and nothing else (#843, #1130). A switch
  // that saved a whole set instead wrote back the copy it read before
  // `switchProfileApps`, seconds earlier, undoing whatever was saved in between.
  // Every reply carries the set as stored, written or not, and this row shows
  // that: on success the new profile with any rename that landed meanwhile, on
  // a refusal the profile that is still active.
  const setActiveProfile = useCallback(
    async (profileId: string, switchClaim?: string): Promise<SetActiveProfileReply> => {
      const reply = await commitActiveProfile(gameKey, profileId, switchClaim)
      if (reply.profileSet === undefined) {
        return reply
      }
      const storedSet = normalizeGameProfileSet(reply.profileSet as Profiles[string] | undefined)
      applyProfileSet(storedSet)
      return { ...reply, storedSet }
    },
    [applyProfileSet, gameKey]
  )

  return {
    profileSet,
    profileState,
    loadProfileSet,
    getProfileRuntimeConfig,
    saveProfileSet,
    setActiveProfile
  }
}
