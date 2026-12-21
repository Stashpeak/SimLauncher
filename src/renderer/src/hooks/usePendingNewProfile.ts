import { useCallback, useEffect, useRef, useState } from 'react'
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
   * The pending "+" profile, for rendering: the editor reads it as unsaved
   * work, with the save bar and the Unsaved Changes dialog (#980).
   */
  pendingNewProfileId: string | null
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
  saveProfileSet,
  isSwitchInFlight
}: {
  isActive: boolean
  getProfileRuntimeConfig: () => Promise<GameProfileSet>
  saveProfileSet: (nextProfileSet: GameProfileSet) => Promise<SaveProfileReply>
  /** The row is switching away, which keeps a "+" profile once it commits. */
  isSwitchInFlight?: () => boolean
}): UsePendingNewProfileResult {
  const { notify, announce } = useNotify()

  // A ref (not state) so the cleanup reads the latest value synchronously and
  // a deliberate commit can clear it before the close fires.
  const pendingNewProfileRef = useRef<{
    newProfileId: string
    previousActiveProfileId: string
  } | null>(null)
  const [pendingNewProfileId, setPendingNewProfileId] = useState<string | null>(null)
  // Every write goes through here, so the rendered copy never disagrees with the ref.
  const setPending = useCallback((next: typeof pendingNewProfileRef.current) => {
    pendingNewProfileRef.current = next
    setPendingNewProfileId(next?.newProfileId ?? null)
  }, [])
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
    setPending(null)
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
  }, [getProfileRuntimeConfig, notify, saveProfileSet, setPending])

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

    // A copy of the active profile enables what it does, so a launch gives main
    // no reason to refuse this (#843). A profile switch still finishing does
    // (#840), and either way nothing was created.
    const created = await saveProfileSet(updatedProfileSet)
    if (created?.success === false) {
      notify(created.error, 'warn')
      return
    }
    if (options?.trackAsPending) {
      setPending({ newProfileId: newProfile.id, previousActiveProfileId })
      // If the editor was closed while this save was in flight, the close effect
      // already ran while the ref was still null and won't re-fire, so discard
      // the freshly-persisted profile now that the store is consistent (#453).
      if (!isActiveRef.current) {
        void discardPendingProfile()
        // Nothing to announce: the profile is already on its way out
        // (Codex on #972).
        return
      }
    } else {
      setPending(null)
    }
    // A "+" profile is provisional: it is kept only once saved, launched or
    // switched away from (#453). The save bar now says it is unsaved and does
    // not expire, and leaving asks (#980), so #949's 5 s instruction toast is
    // gone; a toast would also sit on the bar's buttons. A screen reader still
    // hears it: the bar appearing is no announcement, being a live region
    // inserted with its text already in it.
    if (options?.trackAsPending) {
      announce(`Added ${newProfile.name}. You have unsaved changes.`)
    } else {
      notify(`Created profile ${newProfile.name}`, 'success')
    }
  }

  const keepPendingProfile = useCallback(() => setPending(null), [setPending])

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
  //
  // Not when the row unmounts mid-switch (an app-level discard remounts the
  // list, CodeRabbit on #1136): the switch goes on without the row and keeps
  // the profile when it commits, and a discard here would race that commit
  // for which profile ends up active. If the switch then fails, the profile
  // stays as an ordinary one.
  const discardPendingProfileRef = useRef(discardPendingProfile)
  const isSwitchInFlightRef = useRef(isSwitchInFlight)
  useEffect(() => {
    discardPendingProfileRef.current = discardPendingProfile
    isSwitchInFlightRef.current = isSwitchInFlight
  }, [discardPendingProfile, isSwitchInFlight])
  useEffect(() => {
    return () => {
      if (isSwitchInFlightRef.current?.()) return
      void discardPendingProfileRef.current()
    }
  }, [])

  return { pendingNewProfileId, createProfile, discardPendingProfile, keepPendingProfile }
}
