import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  createProfileId,
  getActiveGameProfile,
  type Game,
  type NamedGameProfile
} from '../../lib/config'
import { ProfileEditor } from '../ProfileEditor'
import { useNotify } from '../Notify'
import {
  getProfileSwitchDiff,
  switchProfileApps,
  launchProfile,
  killLaunchedApps,
  relaunchMissingProfile
} from '../../lib/electron'
import { formatKillFailures } from '../../lib/killFailures'
import { formatStrandedConsentPrompts } from '../../../../shared/strandedConsentPrompts'
import { formatSkippedLaunchEntries } from '../../lib/skippedLaunchEntries'
import { getSwitchGameArgsNote } from '../../lib/switchGameArgsNote'
import { useGameProfile } from '../../hooks/useGameProfile'
import { useProfileMenu } from '../../hooks/useProfileMenu'
import { useEditorHandOff } from '../../hooks/useEditorHandOff'
import {
  describeLaunchRefusal,
  toRowLaunchState,
  type LaunchLockHandle,
  type RowLaunchState
} from '../../hooks/useLaunchBlock'
import { GameIcon } from './GameIcon'
import { GameRowTitle } from './GameRowTitle'
import type { RunningAppIcon } from './RunningAppsStrip'
import { GameRowActions } from './GameRowActions'
import { ConfirmDialog } from '../ConfirmDialog'
import { useAppDirty } from '../../contexts/AppDirtyContext'

export function GameRow({
  game,
  isActive,
  isRunning,
  isGameRunning,
  gameStatusWarning,
  gameStatusDismissPath,
  gameStatusTracked,
  runningAppIcons,
  hasClosableApps,
  gamePathMissing,
  gameIconUrl,
  isDimmed,
  launchState,
  launchLock,
  onRunningStateRefresh,
  onToggleEditor,
  onCloseEditor,
  cacheInitialized
}: {
  game: Game
  isActive: boolean
  // Aggregate: any tracked app under this game's key is running (game exe OR a
  // companion). Drives sorting, dimming, relaunch-missing and the switch
  // confirm — all of which mean "this profile has something running".
  isRunning: boolean
  // Narrow: the game's OWN executable is running. Drives only the green status
  // dot, whose tooltip/label assert the game itself is running (#587).
  isGameRunning: boolean
  // Set when the green dot is driven by a warning entry rather than a live
  // process — carries the warning text and the path to dismiss so the icon can
  // offer Dismiss (#737). `tracked` mirrors the companion strip: it picks the
  // Dismiss menu label (untracked mismatch stub → "Dismiss Icon"; still-running
  // kill-failed exe → "Dismiss Warning"), so the game exe's own kill-failure
  // isn't mislabelled as an orphaned-icon dismissal.
  gameStatusWarning?: string
  gameStatusDismissPath?: string
  gameStatusTracked?: boolean
  runningAppIcons: RunningAppIcon[]
  // This profile has companion apps a Close Apps click would close, even though
  // none of them are in `runningAppIcons` (#673). Chronic and ambient rather
  // than session state: after a restart, after the process-tracking toggle is
  // cycled, or whenever a companion autostarts with Windows.
  hasClosableApps: boolean
  // This game's configured executable no longer resolves on disk (#794). Config
  // state, not process state, which is why it is a badge next to the title and
  // never the status dot: the dot's vocabulary is entirely about processes
  // (green = running, amber ring = cannot tell, #737), so any dot on an idle row
  // would read as "something is running".
  gamePathMissing: boolean
  gameIconUrl?: string
  isDimmed: boolean
  // The launch lock as this row renders it. Global: any game's launch, or main's
  // settle window after it, blocks every row (#875).
  launchState: RowLaunchState
  // Every launch this row starts goes through `launchLock.run`, which takes the
  // lock before the IPC call and holds it for main's settle window after it.
  launchLock: LaunchLockHandle
  onRunningStateRefresh: () => Promise<void>
  onToggleEditor: () => void
  // Explicit close for this row's editor (key-guarded functional update) so the
  // async discard path can close without a stale toggle reopening/closing the
  // wrong row if the user opens another editor mid-await (#453 Codex P2).
  onCloseEditor: () => void
  cacheInitialized: boolean
}): ReactNode {
  const { notify, announce } = useNotify()
  const [profileSwitchConfirm, setProfileSwitchConfirm] = useState<{
    nextProfileId: string
    nextProfileName: string
    message: string
  } | null>(null)
  const {
    profileMenuOpen,
    openProfileMenu,
    closeProfileMenu,
    newProfileFormOpen,
    setNewProfileFormOpen,
    newProfileName,
    setNewProfileName,
    profileMenuRef,
    menuRef,
    triggerRef,
    handleProfileMenuTriggerKeyDown,
    handleProfileMenuKeyDown,
    newProfileInputRef
  } = useProfileMenu()
  const {
    profileSet,
    profileState,
    loadProfileSet,
    getProfileRuntimeConfig,
    saveProfileSet,
    setActiveProfile
  } = useGameProfile(game.key, isActive)

  // Tracks a profile created by the editor "+" that has not yet been kept on
  // purpose (saved / launched / switched-away-from). If the editor is closed
  // while this is set, the profile is removed and the previously-active profile
  // is restored, so create-then-discard leaves no orphan (#453). A ref (not
  // state) so the cleanup reads the latest value synchronously and a deliberate
  // commit can clear it before the close fires.
  const pendingNewProfileRef = useRef<{
    newProfileId: string
    previousActiveProfileId: string
  } | null>(null)
  // Mirror of isActive readable from async tails (handleCreateProfile) where the
  // captured prop would be stale.
  const isActiveRef = useRef(isActive)
  useEffect(() => {
    isActiveRef.current = isActive
  }, [isActive])

  // The rendered half of the lock. Continuations that suspended on an IPC call
  // read `launchLock.read()` instead: a prop is the answer from before they
  // suspended, and a launch that started in between never reaches them through
  // a re-render (Codex on #864).
  const isLaunchBlocked = launchState.phase !== 'idle'

  // What a profile change is told while the launch lock is held: this game
  // launching, another game, or main's settle window with the seconds left
  // (#875). The row's switch asks it at its entry, and the editor asks it before
  // a delete, because deleting the active profile makes another one active and
  // is a switch too (#843). One helper, so the two cannot drift apart. Read from
  // the lock as it is now rather than from the rendered prop, so it is right
  // whenever it is asked.
  const getLaunchRefusal = useCallback(
    () => describeLaunchRefusal(toRowLaunchState(launchLock.read(), game.key), game.name),
    [launchLock, game.key, game.name]
  )

  // Removes a still-pending "+" profile and restores the previously-active one.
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

  const handleCreateProfile = async (name: string, options?: { trackAsPending?: boolean }) => {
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

  const switchToProfile = async (nextProfileId: string, skipRunningConfirm = false) => {
    if (nextProfileId === '__new__') {
      setNewProfileFormOpen(true)
      return
    }

    if (nextProfileId === profileSet.activeProfileId) {
      closeProfileMenu(true)
      return
    }

    // Not gated on `isRunning`, and that is the fix rather than an oversight
    // (#843). A row whose game is not running skips the diff branch below and
    // falls through to a bare commit, which used to call
    // `abortActiveLaunches(gameKey)` in main. Since `activeLaunchControllers`
    // holds one controller per GAME, the abort took down the entire in-flight
    // sequence rather than the leaving entry, and the game never started. Main
    // now refuses that commit instead, but only while THIS game launches; the
    // lock here also covers another game's launch and main's settle window
    // (#875 decision 9).
    //
    // Main refuses the other path too: `switch-profile-apps` bails on
    // `isAnyLaunchActive() || hasOtherActiveLaunchControllers()`. Only the
    // empty-diff fall-through was more permissive than the path beside it, so
    // this makes the two agree rather than inventing a rule.
    //
    // The lock covers the whole dangerous span by construction: the abort only
    // reaches controllers still in the registry, every one is unregistered in a
    // `finally` when its sequence returns, and every launch initiator takes the
    // lock through `launchLock.run`, synchronously, before its IPC goes out.
    //
    // This is the entry gate. It is not the last word: everything after this
    // point is separated from the commit by at least one await, so the
    // authoritative check is the one immediately before `setActiveProfile`,
    // which reads the lock as it is then. Refusing early is still worth it,
    // because it spares an IPC round-trip and, on a running row, avoids raising
    // a switch confirmation for something that is going to be refused anyway.
    // The toast says which of the three it is: this game launching, another
    // game, or main's settle window with the seconds left (#875).
    const refusal = getLaunchRefusal()
    if (refusal) {
      notify(refusal, 'warn')
      return
    }

    const latestProfileSet = await getProfileRuntimeConfig()

    const currentProfile = getActiveGameProfile(latestProfileSet)
    const nextProfile = latestProfileSet.profiles.find((profile) => profile.id === nextProfileId)

    // Deleted after the menu was drawn. Nothing has moved yet, so this only
    // says so, in the words the commit uses for the same case.
    if (!nextProfile) {
      const shownName = profileSet.profiles.find((profile) => profile.id === nextProfileId)?.name
      notify(`${shownName ?? 'That profile'} no longer exists.`, 'warn')
      return
    }

    try {
      let switchWarning: string | undefined
      // The run id of the lock this switch took, so the check below can tell
      // OUR OWN lock from anyone else's (Codex P1 on #864). A confirmed running
      // switch takes the lock itself and holds it through main's settle window,
      // so a check that rejected any active lock would reject this switch's own,
      // leave the apps moved and never save the profile. It is also the case
      // that needs the check least: running `switchProfileApps` means main's
      // guard already ran.
      //
      // An id rather than a boolean, because ownership has to expire. It ends
      // the moment the lock goes back, whether that is immediately (main reports
      // no settle window) or ten seconds later (the window running out while
      // the refresh below is still pending). In both cases the next lock is a
      // new run with a new id, and both were shipped as bugs when ownership was
      // a boolean (Codex twice on #864).
      let ownLaunchRunId: number | null = null

      if (isRunning) {
        const diff = await getProfileSwitchDiff(game.key, currentProfile.id, nextProfile.id)

        if (diff.toStopCount > 0 || diff.toStartCount > 0) {
          const parts: string[] = []
          if (diff.toStopCount > 0) parts.push(`stop ${diff.toStopCount} app(s)`)
          if (diff.toStartCount > 0) parts.push(`start ${diff.toStartCount} app(s)`)
          const message = `Switch to "${nextProfile.name}" while the game is running? This will ${parts.join(' and ')}.`

          if (!skipRunningConfirm) {
            // Close the menu BEFORE the dialog opens (Codex P1 on #884). The
            // menu lives in a portal inside #root, so the dialog's focus trap
            // covers and inerts it either way; this is about what the user
            // comes back to. Left open, the menu would still be there under
            // the dialog, with the item they clicked focused, and dismissing
            // the dialog would return focus into a menu whose selection did
            // not happen. Focus goes to the trigger synchronously, not through
            // closeProfileMenu(true): that one focuses on the next animation
            // frame, which would land after the dialog took focus and steal
            // it back. The trap records the trigger as the element to return
            // to, so dismissing the dialog puts focus on the trigger. Without
            // scrolling, like every focus restoration (#948).
            triggerRef.current?.focus({ preventScroll: true })
            closeProfileMenu(false)
            setProfileSwitchConfirm({
              nextProfileId: nextProfile.id,
              nextProfileName: nextProfile.name,
              message
            })
            return
          }

          const switching = launchLock.run(game.key, () =>
            switchProfileApps(game.key, currentProfile.id, nextProfile.id)
          )
          // Read straight after `run`, which takes the lock synchronously, so
          // this is the id of the lock this switch holds.
          ownLaunchRunId = launchLock.read().runId
          const result = await switching
          // Main kills the leaving prompts before the switch can cancel or
          // fail, so a stranded consent prompt has to be reported on every one
          // of the three exits below. The count exists only in this result, so
          // whichever branch drops it drops it for good (#809, #873).
          const strandedNote = formatStrandedConsentPrompts(result.strandedConsentPrompts)
          // Close Apps mid-switch cancels the new profile's launch sequence
          // (#670) — the user asked to stop, so this is neither a success nor
          // an error; the switch is not saved and can simply be retried.
          if (result.cancelled) {
            notify(
              [result.message || 'Launch cancelled: closed apps instead.', strandedNote]
                .filter(Boolean)
                .join(' '),
              'warn'
            )
            return
          }
          if (!result.success) {
            const failedSkippedDetail =
              result.skipped && result.skipped.length > 0
                ? ` ${formatSkippedLaunchEntries(result.skipped, { gameKey: game.key, gameName: game.name })}`
                : ''
            notify(
              [`${result.error || 'Failed to switch profile'}${failedSkippedDetail}`, strandedNote]
                .filter(Boolean)
                .join(' '),
              'error'
            )
            return
          }

          const switchWarnings: string[] = []
          if (result.killFailures && result.killFailures.length > 0) {
            switchWarnings.push(formatKillFailures(result.killFailures))
          }
          if (result.skipped && result.skipped.length > 0) {
            switchWarnings.push(
              formatSkippedLaunchEntries(result.skipped, { gameKey: game.key, gameName: game.name })
            )
          }
          if (result.warning) {
            switchWarnings.push(result.warning)
          }
          // The success path never displays `result.message`, so without an
          // entry here the user gets a plain "Switched to X" and an
          // unexplained dialog (#809).
          if (strandedNote) {
            switchWarnings.push(strandedNote)
          }
          switchWarning = switchWarnings.length > 0 ? switchWarnings.join(' ') : undefined
        }

        await onRunningStateRefresh()
      }

      // The authoritative check, in the same block as the action it guards.
      //
      // The earlier one is not enough, and the reason is the empty-diff case
      // (Codex on #864): on a running row `getProfileSwitchDiff` and
      // `onRunningStateRefresh` are both awaited above, and when the diff is
      // empty `switchProfileApps` is skipped entirely, so main's own launch
      // guard never runs. A launch starting during either await would otherwise
      // arrive here unopposed. Main refuses the commit while this game launches
      // (#843), but not during another game's launch or the settle window, which
      // this check covers.
      //
      // Bailing here can leave a switch half applied, when `switchProfileApps`
      // succeeded and a launch began during the refresh that follows it. That
      // is the better of the two outcomes and is chosen deliberately: an
      // unsaved profile whose apps have moved is visible, recoverable by
      // retrying the switch, and the same shape this function already produces
      // on a failed switch. The alternative is killing a launch the user just
      // started, which is #843 itself and gives them a game that never starts
      // with nothing on screen to explain it.
      const lockNow = launchLock.read()
      const lateRefusal =
        lockNow.runId === ownLaunchRunId
          ? null
          : describeLaunchRefusal(toRowLaunchState(lockNow, game.key), game.name)
      if (lateRefusal) {
        notify(lateRefusal, 'warn')
        return
      }

      // The commit is what cancels a pending UAC handoff the outgoing profile
      // leaves behind, and it is reached on every switch, including the ones
      // that skip `switchProfileApps` entirely because the diff is empty
      // (#782). The stranded-prompt note is not read back from it: main pushes
      // it to the toast layer itself, because three other callers change the
      // active profile the same way and none of them would think to look.
      //
      // Only the id is sent, never the set read above (#1130). That copy is
      // from before `switchProfileApps`, which can run for seconds, and saving
      // it undid any rename, delete or slot shift saved in the meantime.
      const committed = await setActiveProfile(nextProfile.id)
      // Refused: this game is launching after all (main's check, which a reset
      // renderer lock cannot get past), or the profile was deleted meanwhile.
      // Nothing was written, so no "Switched to", and a pending "+" profile is
      // still pending.
      if (!committed.success) {
        notify(
          committed.reason === 'launch-active'
            ? committed.error
            : `${nextProfile.name} no longer exists.`,
          'warn'
        )
        return
      }
      // Switching to another profile keeps the pending "+" profile on purpose,
      // so it's no longer a discard-on-close candidate (#453).
      pendingNewProfileRef.current = null
      closeProfileMenu(true)
      // The destination as committed, not as read before the switch: a rename
      // or new game arguments saved while it ran are what the toast describes.
      const destination =
        committed.storedSet?.profiles.find((profile) => profile.id === nextProfile.id) ??
        nextProfile
      // Folded into this one toast, never a second: both would write the same
      // live region in one turn and a screen reader would read only the last.
      const gameArgsNote = getSwitchGameArgsNote(isGameRunning, currentProfile, destination, game)
      const switchMessage = switchWarning || `Switched to ${destination.name}`
      notify(
        gameArgsNote ? `${switchMessage.replace(/\.?$/, '.')} ${gameArgsNote}` : switchMessage,
        switchWarning ? 'warn' : 'success',
        switchWarning || gameArgsNote ? 5000 : undefined
      )
    } catch (err) {
      notify('Failed to switch profile', 'error')
      console.error(err)
    }
  }

  const handleProfileSelect = (nextProfileId: string) => {
    void switchToProfile(nextProfileId)
  }

  const handleConfirmProfileSwitch = () => {
    if (!profileSwitchConfirm) return

    const nextProfileId = profileSwitchConfirm.nextProfileId
    setProfileSwitchConfirm(null)
    void switchToProfile(nextProfileId, true)
  }

  const handleNewProfileSubmit = async () => {
    const trimmedName = newProfileName.trim()

    if (trimmedName.length === 0) {
      return
    }

    await handleCreateProfile(trimmedName)
    setNewProfileName('')
    setNewProfileFormOpen(false)
    closeProfileMenu(true)
  }

  // When the profile editor is open and its own launch button is pressed, the
  // editor registers its launcher here so the GameRow's launch path (keyboard
  // shortcut, row button) delegates to the same flow — ensuring the editor's
  // dirty-check confirm fires before the launch instead of being bypassed.
  const handleLaunchRequest = useRef<(() => void) | null>(null)

  const handleLaunch = async () => {
    if (isActive && handleLaunchRequest.current) {
      handleLaunchRequest.current()
      return
    }

    if (isLaunchBlocked) {
      return
    }

    // Capture BEFORE launching: this is a fresh game start only if the GAME EXE
    // wasn't already running. Use isGameRunning, not the aggregate isRunning — if
    // only a companion was up (game not running), launching the game IS a primary
    // launch and the "now running" cue should fire; the aggregate would suppress
    // it (#587).
    const wasRunning = isGameRunning

    try {
      // Polite SR cue that a launch has begun. The button's spinner + aria-busy
      // are visual/verbosity-dependent; this live-region announcement is the
      // reliable spoken "launch started" feedback, paired with the existing
      // "X is now running" settle cue (#612).
      announce(`Launching ${game.name}`)
      const result = await launchLock.run(game.key, () => launchProfile(game.key), {
        primaryLaunch: !wasRunning
      })

      // A kill (Close Apps) mid-sequence stopped the loop before it spawned
      // everything (#670) — this is neither a success nor a failure, so it
      // gets its own toast rather than falling into either branch below.
      if (result.cancelled) {
        notify(result.message || 'Launch cancelled: closed apps instead.', 'warn')
        return
      }

      if (!result.success) {
        // The all-invalid failure ("No valid executable paths configured.")
        // carries the skipped detail too — name what's broken (#639).
        const failedSkippedDetail =
          result.skipped && result.skipped.length > 0
            ? ` ${formatSkippedLaunchEntries(result.skipped, { gameKey: game.key, gameName: game.name })}`
            : ''
        notify(`${result.error || 'Failed to launch profile'}${failedSkippedDetail}`, 'error')
        return
      }

      // A moved/deleted exe is filtered out before spawn but must not read as
      // a plain success (#639) — surface it as a warning naming what was
      // skipped, alongside any elevated-launch warning.
      const launchWarnings: string[] = []
      if (result.skipped && result.skipped.length > 0) {
        launchWarnings.push(
          formatSkippedLaunchEntries(result.skipped, { gameKey: game.key, gameName: game.name })
        )
      }
      if (result.warning) {
        launchWarnings.push(result.warning)
      }
      // The warning changes the toast type, not the story — keep the launch
      // summary (e.g. "skipped N already running") instead of dropping it.
      if (launchWarnings.length > 0 && result.message) {
        launchWarnings.push(result.message)
      }
      const launchWarning = launchWarnings.length > 0 ? launchWarnings.join(' ') : undefined
      notify(
        launchWarning || result.message || `Launching ${game.name}`,
        launchWarning ? 'warn' : 'success',
        launchWarning ? 5000 : undefined
      )
    } catch (err) {
      notify('Failed to launch profile', 'error')
      console.error(err)
    }
  }

  const handleKill = async () => {
    try {
      const result = await killLaunchedApps(game.key)
      await onRunningStateRefresh()

      // A cancelled elevated handoff strands its consent prompt whether the
      // rest of the kill succeeded or not, so this is appended on BOTH paths
      // (#809). The failure path is the likelier of the two: access-denied is
      // the canonical kill failure for exactly the elevated-tool profiles that
      // can produce a pending handoff in the first place.
      const strandedNote = formatStrandedConsentPrompts(result.strandedConsentPrompts)

      if (!result.success) {
        const message = result.error || formatKillFailures(result.failures)
        // Nothing closed is a failure. Something closed and something not is a
        // warning: the action did work and left work. Both were amber before,
        // and so was success, so the one signal that told them apart carried
        // nothing (#889).
        notify(
          [message, strandedNote].filter(Boolean).join(' '),
          result.closedCount > 0 ? 'warn' : 'error',
          6000
        )
        return
      }

      // Green only when something was closed. Nothing to close keeps the amber
      // with its reason in the text, and so does a stranded consent prompt,
      // which is still on screen for the user to deal with (#809).
      notify(
        [result.message || `Closing companion apps for ${game.name}`, strandedNote]
          .filter(Boolean)
          .join(' '),
        result.closedCount > 0 && !strandedNote ? 'success' : 'warn'
      )
    } catch (err) {
      notify('Failed to close companion apps', 'error')
      console.error(err)
    }
  }

  const handleRelaunchMissing = async () => {
    if (isLaunchBlocked) {
      return
    }

    try {
      const result = await launchLock.run(game.key, () => relaunchMissingProfile(game.key))

      // Same cancellation case as handleLaunch above (#670).
      if (result.cancelled) {
        notify(result.message || 'Launch cancelled: closed apps instead.', 'warn')
        return
      }

      if (!result.success) {
        const failedSkippedDetail =
          result.skipped && result.skipped.length > 0
            ? ` ${formatSkippedLaunchEntries(result.skipped, { gameKey: game.key, gameName: game.name })}`
            : ''
        notify(
          `${result.error || 'Failed to relaunch missing apps'}${failedSkippedDetail}`,
          'error'
        )
        return
      }

      const relaunchWarnings: string[] = []
      if (result.skipped && result.skipped.length > 0) {
        relaunchWarnings.push(
          formatSkippedLaunchEntries(result.skipped, { gameKey: game.key, gameName: game.name })
        )
      }
      if (result.warning) {
        relaunchWarnings.push(result.warning)
      }
      if (relaunchWarnings.length > 0 && result.message) {
        relaunchWarnings.push(result.message)
      }
      const relaunchWarning = relaunchWarnings.length > 0 ? relaunchWarnings.join(' ') : undefined
      notify(
        relaunchWarning || result.message || 'Relaunching missing apps',
        relaunchWarning ? 'warn' : 'success',
        relaunchWarning ? 5000 : undefined
      )
    } catch (err) {
      notify('Failed to relaunch missing apps', 'error')
      console.error(err)
    }
  }

  // Stable, human-readable id for the editor panel — used by aria-controls on
  // the toggle button. Prefer game.key (always present in production) and fall
  // back to the React-generated id only as a safety net in tests / edge cases.
  const reactId = useId()
  const editorId = `profile-editor-${game.key || reactId}`

  const rowRef = useRef<HTMLDivElement | null>(null)
  const { requestProfileEditorClose } = useAppDirty()

  const handleToggle = () => {
    // Closing: route through the editor's own dirty-confirm flow so unsaved
    // edits aren't silently dropped when the user clicks the X (#427). When
    // no editor is registered (clean / wrong row), the call returns false
    // and we fall through to the plain toggle.
    if (isActive && requestProfileEditorClose()) {
      return
    }
    onToggleEditor()
    if (!isActive && rowRef.current) {
      // Defer one tick so the editor panel has started its CSS expand
      // transition before scrollIntoView measures the row's new height.
      setTimeout(() => {
        rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }, 50)
    }
  }

  // Closing (#957) or reverting (#951) the editor from inside leaves focus on the gear.
  const editorHandOff = useEditorHandOff({ game, isActive, editorId, rowRef, onCloseEditor })

  const activeProfile = getActiveGameProfile(profileSet)
  // Close Apps displaces Launch only when the strip shows companions AND main
  // reports something it would actually close for this game. The strip alone
  // is not enough: it holds this row's companions, while the kill path refuses
  // more than this row can see, such as an app another profile lists under
  // "Secondary executables to watch" (#932, Codex P2 on #1094). Counting a chip
  // the kill path refuses offered a red Close Apps that closed nothing, and
  // because it REPLACES the primary rather than adding to it, the row lost its
  // Launch button for as long as that app ran (#947). `hasClosableApps` is
  // main's own answer to "what would a click close", published with the same
  // tick as the strip.
  // Narrowing, never widening: the ambient case below still must not reach here.
  const canKill = runningAppIcons.length > 0 && hasClosableApps && profileState.killControlsEnabled
  // Deliberately NOT folded into `canKill`, which swaps the primary button
  // rather than adding to it (`GameRowActions.tsx`): folding it in would hand a
  // user with an autostarted SimHub a red Close Apps primary and NO way to
  // launch the game from the row, removing the one in-app recovery this bug
  // leaves intact. Close Apps displaces Launch only when there is visible
  // session state; ambient closable state gets a secondary control instead.
  const canCloseLeftovers = !canKill && hasClosableApps && profileState.killControlsEnabled
  const canRelaunch = isRunning && profileState.relaunchControlsEnabled

  return (
    <div
      role="listitem"
      // Name the list item so Narrator announces the game (e.g. "Assetto Corsa,
      // 3 of 7") instead of synthesizing a bare list marker ("bullet") in front
      // of each focused control in the row (#612). Keeps the list semantics.
      aria-label={game.name}
      // No z-index lift while the menu is open any more: the menu is portalled
      // out of the row (#884), so the row has nothing to raise above its
      // siblings. scroll-mt-18 stops handleToggle's scrollIntoView below the
      // window header, which is drawn over the view (#1039): 72px is the view's
      // pt-16 plus the list's py-2, exactly where the first row sits at rest, so
      // an opened row lands there and the first row does not move at all.
      className={`game-row-container group/row relative scroll-mt-18 flex flex-col ${isActive ? '' : 'gap-2'} transition-opacity duration-300 z-0 ${isDimmed ? 'opacity-45' : 'opacity-100'}`}
      ref={rowRef}
    >
      {/* min-h, not h: every ordinary row is exactly 72px (its tallest content
          is the 48px icon, 66px with the padding), but a broken row with
          companions running can need a third line at high zoom, and a fixed
          height ran it into the border (#886). */}
      <div className="accent-subtle-hover glass-surface flex min-h-[72px] w-full items-center justify-between rounded-[20px] px-6 py-2 z-0">
        {/* The `min-w-0` chain down to the title is what lets a long name give
            way instead of pushing the row wider than it is. A flex item refuses
            to shrink below its content by default, and this row is one line
            with the action group on the other side of a `justify-between`, so
            without it an overflowing title walks into Launch and Close Apps.
            That is worst at the 175% zoom preset, where an 800px window is only
            about 457 CSS pixels wide (Codex on PR #858). The broken-path badge
            used to share the title's line and squeeze it to `RaceRo...`, so it
            now sits on the line below (#886). Truncated text stays whole in the
            accessibility tree, and the row's own `aria-label` carries the full
            name anyway. `flex-1` is for the size container in GameRowTitle. */}
        <div className="flex min-w-0 flex-1 items-center gap-5">
          <GameIcon
            game={game}
            isRunning={isGameRunning}
            iconUrl={gameIconUrl}
            warning={gameStatusWarning}
            dismissPath={gameStatusDismissPath}
            tracked={gameStatusTracked}
          />
          <GameRowTitle
            name={game.name}
            pathMissing={gamePathMissing}
            runningAppIcons={runningAppIcons}
            cacheInitialized={cacheInitialized}
          />
        </div>

        <GameRowActions
          isActive={isActive}
          launchState={launchState}
          canKill={canKill}
          canCloseLeftovers={canCloseLeftovers}
          canRelaunch={canRelaunch}
          onPrimary={handleLaunch}
          onKill={handleKill}
          onRelaunchMissing={handleRelaunchMissing}
          onToggleEditor={handleToggle}
          gameName={game.name}
          activeProfileName={activeProfile.name}
          editorId={editorId}
          profileMenuProps={{
            profileSet,
            activeProfile,
            profileMenuOpen,
            openProfileMenu,
            closeProfileMenu,
            profileMenuRef,
            menuRef,
            triggerRef,
            handleProfileMenuTriggerKeyDown,
            handleProfileMenuKeyDown,
            newProfileFormOpen,
            newProfileName,
            setNewProfileName,
            newProfileInputRef,
            gameName: game.name,
            onProfileSelect: handleProfileSelect,
            onNewProfileSubmit: handleNewProfileSubmit
          }}
        />
      </div>

      <div
        id={editorId}
        className={`profile-editor-wrapper relative z-0 ${isActive ? 'profile-editor-open' : 'profile-editor-closed'}`}
      >
        <div className="overflow-hidden">
          {isActive && (
            <div className="pb-4">
              {/* Keyed so a profile change remounts the editor instead of
                  reusing the instance. useDirtyTracking captures its baseline
                  once and only resetDirty clears it, so a reused instance
                  carries the previous profile's baseline into the new one and
                  reports changes nobody made (#880). The baseline is only ever
                  compared against, never written: handleSave builds the
                  profile from local state, so the harm was the spurious dirty
                  flag, not the saved profile (checked on #924). The key starts
                  with the identity the editor reports itself under in
                  reportProfileEditorDirty; the revision on the end is how a
                  discard that keeps the editor open reloads it (#951). */}
              <ProfileEditor
                key={`${game.key}:${profileSet.activeProfileId}:${editorHandOff.revision}`}
                gameKey={game.key}
                activeProfileId={profileSet.activeProfileId}
                onProfilesChanged={loadProfileSet}
                onClose={editorHandOff.close}
                onReverted={editorHandOff.revert}
                onLoaded={editorHandOff.loaded}
                onCreateProfile={() =>
                  void handleCreateProfile('New Profile', { trackAsPending: true })
                }
                onProfileCommitted={() => {
                  pendingNewProfileRef.current = null
                }}
                onDiscarded={discardPendingProfile}
                getLaunchRefusal={getLaunchRefusal}
                onLaunchRequest={(launcher) => {
                  handleLaunchRequest.current = launcher
                }}
                runLaunch={(launch) => {
                  announce(`Launching ${game.name}`)
                  // primaryLaunch only when the game EXE wasn't already running
                  // (isGameRunning, not the aggregate), so the "now running" cue
                  // isn't spoken for a launch that merely (re)starts companion
                  // apps for an already-running game — but still fires when
                  // only a companion was up (#587).
                  return launchLock.run(game.key, launch, { primaryLaunch: !isGameRunning })
                }}
              />
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={profileSwitchConfirm !== null}
        title="Switch Running Profile"
        message={profileSwitchConfirm?.message || ''}
        saveLabel="Switch Profile"
        cancelLabel="Keep Current"
        onSave={handleConfirmProfileSwitch}
        onCancel={() => setProfileSwitchConfirm(null)}
      />
    </div>
  )
}
