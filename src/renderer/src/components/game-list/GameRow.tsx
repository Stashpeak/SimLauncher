import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { getActiveGameProfile, type Game } from '../../lib/config'
import { ProfileEditor, type UnsavedEditsAction, type UnsavedEditsGuard } from '../ProfileEditor'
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
import { createSwitchClaimHolder } from '../../lib/switchClaim'
import { PROFILE_SWITCH_CHANGED_MESSAGE } from '../../../../shared/profileSwitch'
import {
  describeSwitchConfirmation,
  describeSwitchOutcome,
  movedApps,
  type ProfileSwitchReply
} from '../../lib/profileSwitchMessages'
import { useGameProfile } from '../../hooks/useGameProfile'
import { usePendingNewProfile } from '../../hooks/usePendingNewProfile'
import { useProfileMenu } from '../../hooks/useProfileMenu'
import { useEditorHandOff } from '../../hooks/useEditorHandOff'
import {
  describeProfileChangeRefusal,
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
  onOpenAppsSettings,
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
  // settle window after it, blocks every row's launch, and every profile change
  // except on a row with nothing running, which only its own game's blocks
  // (#875 decision 9, item 4).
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
  // Settings at Utility Apps, for the editor's empty apps list (#1093). The
  // App's navigation asks about unsaved changes first, the editor's included.
  onOpenAppsSettings?: () => void
  cacheInitialized: boolean
}): ReactNode {
  const { notify, announce } = useNotify()
  // A switch of this row is past its launch refusal and not finished yet. The
  // ref is the synchronous copy: a second switch picked from the menu while
  // one runs is turned away by it, so it cannot end the first one's lock
  // (CodeRabbit on #1136).
  const [switchInFlight, setSwitchInFlight] = useState(false)
  const switchInFlightRef = useRef(false)
  // Main holds a switch from its close phase until the commit (#987); this
  // gives the claim back on every exit that does not reach the commit.
  const switchClaim = useMemo(() => createSwitchClaimHolder(game.key), [game.key])
  // The switch's question, with the apps it named by the ids main confirms the
  // switch by, so the switch closes only what the user saw (#879).
  const [profileSwitchConfirm, setProfileSwitchConfirm] = useState<{
    nextProfileId: string
    nextProfileName: string
    message: string
    confirmedEntryIds: string[]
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

  const { pendingNewProfileId, createProfile, discardPendingProfile, keepPendingProfile } =
    usePendingNewProfile({
      isActive,
      getProfileRuntimeConfig,
      saveProfileSet,
      isSwitchInFlight: () => switchInFlightRef.current
    })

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
  // whenever it is asked. With nothing running, only this game's own lock
  // refuses (#875 decision 9, item 4). The switch's last check passes
  // `rowIsRunning` itself, to give a switch whose apps moved that same rule
  // (#1166).
  const getLaunchRefusal = useCallback(
    (rowIsRunning = isRunning) =>
      describeProfileChangeRefusal(launchLock.read(), game.key, game.name, rowIsRunning),
    [launchLock, game.key, game.name, isRunning]
  )

  // The open editor's question about its unsaved edits, registered by the
  // editor itself. A switch or a create from the row's menu replaces the
  // profile on screen, and before #924 the edits went with it unasked.
  const unsavedEditsGuardRef = useRef<UnsavedEditsGuard | null>(null)
  const registerUnsavedEditsGuard = useCallback((guard: UnsavedEditsGuard | null) => {
    unsavedEditsGuardRef.current = guard
  }, [])

  // True to go ahead. When the editor has something to ask, the menu closes
  // first and focus goes to its trigger, for the reason given at the switch
  // confirmation below (Codex P1 on #884).
  const confirmUnsavedEdits = async (action: UnsavedEditsAction): Promise<boolean> => {
    const asking = unsavedEditsGuardRef.current?.(action)
    if (!asking) return true
    triggerRef.current?.focus({ preventScroll: true })
    closeProfileMenu(false)
    return asking
  }

  // `confirmedEntryIds`: the user already answered both questions below, and
  // this is the switch confirmation re-entering with the apps it agreed to.
  const switchToProfile = async (
    nextProfileId: string,
    confirmedEntryIds: string[] | null = null
  ) => {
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
    // lock here also covers this game's settle window, when apps just started
    // may not show as running yet (#875 decision 9). On a row with nothing
    // running that is all it covers: another game's launch does not stop a
    // bare save (item 4).
    //
    // A running row is refused by any lock. Main refuses its other path too:
    // `switch-profile-apps` bails on `isAnyLaunchActive() ||
    // hasOtherActiveLaunchControllers()`, and the empty-diff fall-through keeps
    // the same rule as the path beside it.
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
    // The toast says which it is: this game launching, another game (only on
    // a running row), or main's settle window with the seconds left (#875).
    const refusal = getLaunchRefusal()
    if (refusal) {
      notify(refusal, 'warn')
      return
    }

    // From the question to the commit the editor is read-only and does not
    // close: a running switch takes seconds, and the commit remounts the
    // editor, so an edit typed in that time, or a close dialog opened, would
    // go with it unasked (#924). A row's own gear and Escape do nothing then.
    if (switchInFlightRef.current) {
      closeProfileMenu(true)
      return
    }
    switchInFlightRef.current = true
    setSwitchInFlight(true)
    try {
      await continueSwitch(nextProfileId, confirmedEntryIds)
    } finally {
      switchClaim.release()
      switchInFlightRef.current = false
      setSwitchInFlight(false)
    }
  }

  const continueSwitch = async (nextProfileId: string, confirmedEntryIds: string[] | null) => {
    // After the refusal, so a switch that is refused never asks first (#875,
    // decision 9): asked the other way round, "Discard & Switch" could drop the
    // edits for a switch that then did not happen. Discard itself drops
    // nothing. The edits go when the switch commits and the editor remounts on
    // the new profile, so Keep Current at the switch confirmation, or any
    // refusal before the commit, leaves them on screen (#879). Save writes
    // them now, before the plan below reads the profile being left.
    if (confirmedEntryIds === null) {
      const shownName = profileSet.profiles.find((profile) => profile.id === nextProfileId)?.name
      if (!(await confirmUnsavedEdits({ kind: 'switch', profileName: shownName }))) return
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
      // Main's reply, when the switch went through it: the toast names what it
      // closed and started (#879).
      let switchResult: ProfileSwitchReply | undefined
      // The run id of the lock this switch took, so the check below can tell
      // OUR OWN lock from anyone else's (Codex P1 on #864). A running switch
      // takes the lock itself and holds it through main's settle window, so a
      // check that rejected any active lock would reject this switch's own,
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

      // Confirmed, but the row stopped running while the question was open:
      // the bare save it would now take is not the switch the user confirmed
      // (break-it review of #879).
      if (confirmedEntryIds !== null && !isRunning) {
        notify(PROFILE_SWITCH_CHANGED_MESSAGE, 'warn')
        return
      }

      if (isRunning) {
        // What the switch may close: what the user confirmed, or nothing when
        // it asked nothing. Null when there is nothing for main to do at all.
        let actionEntryIds = confirmedEntryIds
        if (actionEntryIds === null) {
          // The plan from main, after any Save above, which can change what
          // the profile being left enables (#879).
          const plan = await getProfileSwitchDiff(game.key, currentProfile.id, nextProfile.id)
          const closing = [...plan.close, ...plan.cancelPrompts]
          // Asked only when the switch closes something, an app still waiting
          // on its prompt included (#879, decision 1). A switch that only
          // starts apps happens at once and its toast names them: it is the
          // switch players meet most, and the same question on it trained
          // Enter through the one that matters.
          if (closing.length > 0) {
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
              message: describeSwitchConfirmation(plan, game.name, isGameRunning),
              confirmedEntryIds: closing.map((app) => app.id)
            })
            return
          }
          // A plan that may have missed an app goes to main too, which plans
          // again and refuses if the app now runs.
          actionEntryIds = plan.start.length > 0 || plan.promptSettledDuringScan ? [] : null
        }

        if (actionEntryIds !== null) {
          // Taking the lock would end another game's launch or settle window
          // that began while the plan was read, and main refuses this switch
          // then anyway. Its refusal would then stamp that window with this
          // game's key, and the other game's row, which may not show its
          // just-started apps yet, would switch as if idle (break-it on #875).
          const busy = getLaunchRefusal()
          if (busy) {
            notify(busy, 'warn')
            return
          }
          const entryIds = actionEntryIds
          const switching = launchLock.run(game.key, () =>
            switchProfileApps(game.key, currentProfile.id, nextProfile.id, entryIds)
          )
          // Read straight after `run`, which takes the lock synchronously, so
          // this is the id of the lock this switch holds.
          ownLaunchRunId = launchLock.read().runId
          const result = switchClaim.keep(await switching)
          // Close Apps mid-switch cancels the new profile's launch sequence
          // (#670) — the user asked to stop, so this is neither a success nor
          // an error; the switch is not saved and can simply be retried. Main
          // may have cancelled leaving prompts by then, and the count exists
          // only in this result (#809, #873).
          if (result.cancelled) {
            notify(
              [
                result.message || 'Launch cancelled: closed apps instead.',
                formatStrandedConsentPrompts(result.strandedConsentPrompts)
              ]
                .filter(Boolean)
                .join(' '),
              'warn'
            )
            return
          }
          // Refused before anything closed: a lock, a deleted profile, or
          // something to close that the user did not confirm, which is said
          // once and not asked again (#879, decision 6). After the close phase
          // a failure no longer stops the switch: it is saved and the failure
          // is reported in its toast (decision 5).
          if (!result.success && !result.closePhaseRan) {
            notify(result.error || 'Failed to switch profile', result.changed ? 'warn' : 'error')
            return
          }
          switchResult = result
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
      // this check covers for a running row whose switch moved nothing. A bare
      // save from a row with nothing running is refused only by this game's own
      // lock (#875 decision 9, item 4), and `isRunning` is the path this switch
      // took, not the row as it is now: a bare save stays one if the row starts
      // running meanwhile.
      //
      // A switch whose apps main already moved gets the bare save's rule too
      // (#1166). What is left of it is the id commit (#1132), which main treats
      // exactly like a bare save: refused only while this game's own sequence
      // runs, and what it cancels is this game's own controller and its own
      // handoffs for the leaving slots (`cancelDepartingHandoffs`). Nothing in
      // it reaches another game, so refusing it for another game's launch or
      // settle window stopped nothing there and left the new profile's apps
      // under the old profile's name. A running switch that moved nothing keeps
      // the running row's rule: refusing it leaves nothing half done, and #987
      // relies on that. That is an empty diff, and also a switch main ran that
      // found nothing left to do, so it is judged by what main did, not by
      // whether main was asked (`movedApps`).
      //
      // The lock this switch took itself never refuses: it is held through
      // main's settle window, so refusing it would refuse every switch that
      // started an app (#864).
      //
      // Bailing here can still leave a switch half applied, when THIS game's
      // launch began during the refresh. That is the better of the two outcomes
      // and is chosen deliberately: an unsaved profile whose apps have moved is
      // visible, recoverable by retrying the switch, and the same shape this
      // function already produces on a failed switch. The alternative is killing
      // a launch the user just started, which is #843 itself and gives them a
      // game that never starts with nothing on screen to explain it.
      const ownsLock = launchLock.read().runId === ownLaunchRunId
      const lateRefusal = ownsLock ? null : getLaunchRefusal(isRunning && !movedApps(switchResult))
      if (lateRefusal) {
        notify(lateRefusal, 'warn')
        return
      }

      // The commit is what cancels a pending UAC handoff the outgoing profile
      // leaves behind, and it is reached on every switch, including the ones
      // that skip `switchProfileApps` entirely because the diff is empty
      // (#782). The count of prompts it strands comes back in its reply and is
      // said in this switch's one toast (#879). The other callers that change
      // the active profile, through `save-profile` and `save-profiles`, get it
      // pushed to the toast layer instead.
      //
      // Only the id is sent, never the set read above (#1130). That copy is
      // from before `switchProfileApps`, which can run for seconds, and saving
      // it undid any rename, delete or slot shift saved in the meantime.
      // With the switch's claim, which main ends when it answers, either way
      // (#987). Only that claim: see `createSwitchClaimHolder`.
      const committed = await switchClaim.commit((...claim) =>
        setActiveProfile(nextProfile.id, ...claim)
      )
      // Refused: this game is launching after all (main's check, which a reset
      // renderer lock cannot get past), the profile was deleted meanwhile, or
      // this is not the switch main holds for the game (#840). Nothing was
      // written, so no "Switched to", and a pending "+" profile is still pending.
      if (!committed.success) {
        notify(
          committed.reason === 'profile-missing'
            ? `${nextProfile.name} no longer exists.`
            : committed.error,
          'warn'
        )
        return
      }
      // Switching to another profile keeps the pending "+" profile on purpose,
      // so it's no longer a discard-on-close candidate (#453).
      keepPendingProfile()
      closeProfileMenu(true)
      // The destination as committed, not as read before the switch: a rename
      // or new game arguments saved while it ran are what the toast describes.
      const destination =
        committed.storedSet?.profiles.find((profile) => profile.id === nextProfile.id) ??
        nextProfile
      // One toast for everything, never a second: two would write the same
      // live region in one turn and a screen reader would read only the last.
      // So the commit's stranded prompts come back to this caller instead of
      // being pushed (#879, decision 4).
      const toast = describeSwitchOutcome({
        destinationName: destination.name,
        result: switchResult,
        game,
        gameArgsNote: getSwitchGameArgsNote(isGameRunning, currentProfile, destination, game),
        strandedConsentPrompts:
          (switchResult?.strandedConsentPrompts ?? 0) + (committed.strandedConsentPrompts ?? 0)
      })
      notify(toast.message, toast.type, toast.durationMs)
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

    const { nextProfileId, confirmedEntryIds } = profileSwitchConfirm
    setProfileSwitchConfirm(null)
    void switchToProfile(nextProfileId, confirmedEntryIds)
  }

  const handleNewProfileSubmit = async () => {
    const trimmedName = newProfileName.trim()

    if (trimmedName.length === 0 || switchInFlightRef.current) {
      return
    }

    // A new profile becomes the active one, so it replaces an open editor's
    // profile the way a switch does (#924).
    if (!(await confirmUnsavedEdits({ kind: 'create' }))) return

    await createProfile(trimmedName)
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
    // Not between this row's switch and its commit, from the button or the
    // editor's: the store still names the profile being left (#840), and the
    // lock this launch takes would make the commit refuse, leaving a half
    // switch. Main refuses it too, for a row that remounted mid-switch.
    if (switchInFlightRef.current) return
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
        launchWarning ? 'warn' : 'success'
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
        // nothing (#889). 6 s, a second over the usual: the text names apps
        // that are still running and now have to be closed by hand (#1163).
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
    // During this row's own switch too: Relaunch starts the STORED profile's
    // missing apps, and until the commit the store names the profile being
    // left. A switch that only closed apps frees the lock at its reply, so
    // the lock alone would let it restart what the switch just closed, and
    // make the commit refuse with `launch-active` (#840, #987).
    if (isLaunchBlocked || switchInFlightRef.current) {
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
        relaunchWarning ? 'warn' : 'success'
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

  const openEditor = () => {
    onToggleEditor()
    // Defer one tick so the editor panel has started its CSS expand
    // transition before scrollIntoView measures the row's new height.
    setTimeout(() => {
      rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 50)
  }

  const handleToggle = () => {
    // Closing: route through the editor's own dirty-confirm flow so unsaved
    // edits aren't silently dropped when the user clicks the X (#427). When
    // no editor is registered (clean / wrong row), the call returns false
    // and we fall through to the plain toggle.
    if (isActive) {
      if (!requestProfileEditorClose()) onToggleEditor()
      return
    }
    // Opening this row closes another row's open editor, so that editor is
    // asked first, as its own close would ask, and this one opens only once
    // it has closed. Before #980 it was unmounted with its edits.
    if (!requestProfileEditorClose(openEditor)) openEditor()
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
            <div className="pb-4" inert={switchInFlight}>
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
                onCreateProfile={() => void createProfile('New Profile', { trackAsPending: true })}
                onProfileCommitted={keepPendingProfile}
                isProvisional={pendingNewProfileId === profileSet.activeProfileId}
                isSwitching={switchInFlight}
                onUnsavedEditsGuard={registerUnsavedEditsGuard}
                onOpenAppsSettings={onOpenAppsSettings}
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

      {/* Destructive, with focus on Keep Current, so Enter closes nothing
          (#879, decision 3). */}
      <ConfirmDialog
        isOpen={profileSwitchConfirm !== null}
        title={`Switch to "${profileSwitchConfirm?.nextProfileName ?? ''}"?`}
        message={profileSwitchConfirm?.message || ''}
        saveLabel="Switch Profile"
        cancelLabel="Keep Current"
        saveClassName="danger-action"
        initialFocus="cancel"
        onSave={handleConfirmProfileSwitch}
        onCancel={() => setProfileSwitchConfirm(null)}
      />
    </div>
  )
}
