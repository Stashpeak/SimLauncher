import { useCallback, useEffect, useRef } from 'react'
import {
  createProfileId,
  getActiveGameProfile,
  type GameProfileSet,
  type NamedGameProfile
} from '../lib/config'
import { useNotify } from '../components/Notify'
import type { SaveProfileReply } from './useGameProfile'

export interface UsePendingNewProfileResult {
  /**
   * Creates a profile as a copy of the active one and makes it active. With
   * `trackAsPending` (the editor's "+") it is provisional until it is kept.
   */
  createProfile: (name: string, options?: { trackAsPending?: boolean }) => Promise<void>
  /** Removes a still-pending "+" profile and restores the previously-active one. */
  discardPendingProfile: () => Promise<void>
  /** The pending profile was kept on purpose (saved, launched, switched away from). */
  keepPendingProfile: () => void
}

/**
 * A profile created by the editor "+" that has not yet been kept on purpose
 * (saved / launched / switched-away-from). If the editor is closed while one
 * is pending, the profile is removed and the previously-active profile is
 * restored, so create-then-discard leaves no orphan (#453).
 */
export function usePendingNewProfile({
  isActive,
  getProfileRuntimeConfig,
  saveProfileSet
}: {
  isActive: boolean
  getProfileRuntimeConfig: () => Promise<GameProfileSet>
  saveProfileSet: (nextProfileSet: GameProfileSet) => Promise<SaveProfileReply>
}): UsePendingNewProfileResult {
  const { notify } = useNotify()

  // A ref (not state) so the cleanup reads the latest value synchronously and
  // a deliberate commit can clear it before the close fires.
  const pendingNewProfileRef = useRef<{
    newProfileId: string
    previousActiveProfileId: string
  } | null>(null)
  // Mirror of isActive readable from async tails (createProfile) where the
  // captured prop would be stale.
  const isActiveRef = useRef(isActive)
  useEffect(() => {
    isActiveRef.current = isActive
  }, [isActive])

  // Clears the ref up front so the two callers (the close effect and the
  // post-save guard) can't double-run, and reads the store fresh so it reflects
  // a just-completed create.
  const discardPendingProfile = useCallback(async () => {
    const pending = pendingNewProfileRef.current
    if (!pending) {
      return
    }
    pendingNewProfileRef.current = null
    const latest = await getProfileRuntimeConfig()
    if (!latest.profiles.some((profile) => profile.id === pending.newProfileId)) {
      return
    }
    const remaining = latest.profiles.filter((profile) => profile.id !== pending.newProfileId)
    if (remaining.length === 0) {
      return
    }
    const restoreId = remaining.some((profile) => profile.id === pending.previousActiveProfileId)
      ? pending.previousActiveProfileId
      : remaining[0].id
    const restored = await saveProfileSet({ activeProfileId: restoreId, profiles: remaining })
    // Main refuses a switch away from a profile while the game launches (#843).
    // A "+" profile starts as a copy of the one it is restored to, so this is
    // not expected, but if it happens the profile stays, and the user is told.
    if (restored?.success === false) {
      const name = latest.profiles.find((profile) => profile.id === pending.newProfileId)?.name
      notify(`${name ?? 'The new profile'} was kept. ${restored.error}`, 'warn')
    }
  }, [getProfileRuntimeConfig, notify, saveProfileSet])

  const createProfile = async (name: string, options?: { trackAsPending?: boolean }) => {
    const trimmedName = name.trim()

    if (trimmedName.length === 0) {
      return
    }

    const nextProfileSet = await getProfileRuntimeConfig()
    const activeProfile = getActiveGameProfile(nextProfileSet)

    // If a previous editor "+" creation is still pending (never kept), drop it
    // so chaining "Discard & Create New" doesn't leak an orphan, and carry its
    // original previous-active id forward so discarding the new profile still
    // restores the profile the user actually started from (#453).
    const existingPending = options?.trackAsPending ? pendingNewProfileRef.current : null
    const baseProfiles = existingPending
      ? nextProfileSet.profiles.filter((profile) => profile.id !== existingPending.newProfileId)
      : nextProfileSet.profiles
    const previousActiveProfileId = existingPending
      ? existingPending.previousActiveProfileId
      : nextProfileSet.activeProfileId

    const newProfile: NamedGameProfile = {
      ...JSON.parse(JSON.stringify(activeProfile)),
      id: createProfileId(),
      name: trimmedName
    }
    const updatedProfileSet = {
      activeProfileId: newProfile.id,
      profiles: [...baseProfiles, newProfile]
    }

    // A copy of the active profile enables what it does, so main has no reason
    // to refuse this (#843). Handled anyway: nothing was created.
    const created = await saveProfileSet(updatedProfileSet)
    if (created?.success === false) {
      notify(created.error, 'warn')
      return
    }
    if (options?.trackAsPending) {
      pendingNewProfileRef.current = { newProfileId: newProfile.id, previousActiveProfileId }
      // If the editor was closed while this save was in flight, the close effect
      // already ran while the ref was still null and won't re-fire, so discard
      // the freshly-persisted profile now that the store is consistent (#453).
      if (!isActiveRef.current) {
        void discardPendingProfile()
        // Nothing to announce: the profile is already on its way out, and
        // "Save it to keep it" would offer to keep something that is gone
        // (Codex on #972).
        return
      }
    } else {
      pendingNewProfileRef.current = null
    }
    // A "+" profile is provisional: it is kept only once saved, launched or
    // switched away from, and closing the editor discards it on purpose (#453).
    // "Created profile" told the user the opposite and the profile then
    // vanished without a word, so say what keeps it instead (#949). Held for
    // 5 s because it is an instruction, not a confirmation.
    if (options?.trackAsPending) {
      notify(
        `Added ${newProfile.name}. Save it to keep it. Closing the editor discards it.`,
        'success',
        5000
      )
    } else {
      notify(`Created profile ${newProfile.name}`, 'success')
    }
  }

  const keepPendingProfile = useCallback(() => {
    pendingNewProfileRef.current = null
  }, [])

  // When this row's editor closes for ANY reason -- explicit close / discard, or
  // being collapsed because another row's (or Settings') editor was opened --
  // discard a still-pending "+" profile. Living in an isActive effect rather
  // than the close handler so it also catches the close-by-opening-another-row
  // path, which never routes through onClose (#453).
  useEffect(() => {
    if (!isActive) {
      void discardPendingProfile()
    }
  }, [isActive, discardPendingProfile])

  // Safety net for unmount paths that never flip isActive — e.g. the
  // refreshKey remount after a config import. Fire-and-forget through a
  // latest-value ref so the empty-deps cleanup can't go stale; double-runs
  // with the discard pipeline (#478) are no-ops because discardPendingProfile
  // clears its ref up front.
  const discardPendingProfileRef = useRef(discardPendingProfile)
  useEffect(() => {
    discardPendingProfileRef.current = discardPendingProfile
  }, [discardPendingProfile])
  useEffect(() => {
    return () => {
      void discardPendingProfileRef.current()
    }
  }, [])

  return { createProfile, discardPendingProfile, keepPendingProfile }
}
