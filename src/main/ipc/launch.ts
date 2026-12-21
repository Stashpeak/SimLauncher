import { ipcMain, type IpcMainInvokeEvent } from 'electron'

import {
  buildActiveProfileLaunchEntries,
  getNamedProfileLeavingKeys,
  getProfileLaunchEntryId,
  hasStoredNamedProfile
} from '../profiles'
import {
  PROFILE_SWITCH_CHANGED_ERROR,
  describeProfileSwitchPlan,
  getSwitchEntryName,
  isProfileSwitchConfirmed,
  planProfileSwitch,
  selectEntriesToStart
} from '../profileSwitchPlan'
import {
  type KillResult,
  type LaunchResult,
  type ProfileLaunchEntry,
  armProfileSwitchBackstop,
  beginProfileSwitch,
  cancelDepartingHandoffs,
  claimProfileSwitch,
  getLaunchSettleRefusal,
  getLaunchSettleRemainingMs,
  getMainLaunchState,
  getProfileSwitchLaunchRefusal,
  getRunningApps,
  hasOtherActiveLaunchControllers,
  isAnyLaunchActive,
  killLaunchedApps,
  killProfileApps,
  launchProfileApps,
  readRunningProcessNames,
  registerActiveLaunch,
  releaseProfileSwitch,
  resolveRunningConfiguredPaths,
  subscribeRunningApps,
  unregisterActiveLaunch,
  unsubscribeRunningApps
} from '../processes'
import { KNOWN_GAME_KEYS } from '../store'
import { isValidExePath, pathsEqual } from '../utils'

/**
 * Returns an error payload when `gameKey` is not a recognised game identifier,
 * or `undefined` when the key is valid. The undefined-on-success convention
 * lets callers short-circuit with `if (err) return err` without a dedicated
 * result wrapper type.
 *
 * IPC inputs are always untrusted: a compromised or misbehaving renderer could
 * send any string. The KNOWN_GAME_KEYS allowlist ensures only pre-declared
 * keys can reach process-management code.
 */
export function validateGameKey(gameKey: unknown): { success: false; error: string } | undefined {
  if (typeof gameKey !== 'string') {
    return { success: false, error: 'Invalid argument' }
  }

  if (!KNOWN_GAME_KEYS.has(gameKey)) {
    return { success: false, error: 'Unknown game key' }
  }

  return undefined
}

/**
 * Returns an error payload when any of the supplied profile IDs are not
 * strings, or `undefined` when all are valid. Profile IDs are free-form
 * user-defined names so they cannot be checked against an allowlist; type
 * validation is the only gate here.
 */
export function validateProfileIds(
  ...profileIds: unknown[]
): { success: false; error: string } | undefined {
  if (profileIds.some((profileId) => typeof profileId !== 'string')) {
    return { success: false, error: 'Invalid argument' }
  }

  return undefined
}

/**
 * Registers a launch-family handler whose reply carries main's post-launch
 * settle window as it stands once the handler is done, so the renderer's launch
 * lock mirrors it (#875).
 *
 * The renderer used to keep a 10 s copy of its own, started only when
 * `launchedCount` was not zero, while main arms the window on any attempted
 * start, failed spawns included. After a launch in which every app failed, main
 * refused for ten seconds while the UI offered everything. Refusals carry it
 * too, so a renderer that was idle while main settled learns the window from
 * the refusal itself. Omitted when no window runs.
 */
function handleWithSettleWindow<Args extends unknown[], Result extends object>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => Promise<Result>
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    const result = await handler(event, ...(args as Args))
    const settleRemainingMs = getLaunchSettleRemainingMs()
    return settleRemainingMs > 0 ? { ...result, settleRemainingMs } : result
  })
}

/**
 * What a switch's close phase did, for its reply (#879). `closePhaseRan` is what
 * tells the renderer the switch has to be saved whatever the start phase does,
 * because the leaving apps are gone and leaving the profile unchanged would be
 * the half switch decision 9 of #875 forbids (decision 5). The apps are named,
 * and a kill failure carries the app's name rather than its file name.
 */
function describeClosePhase(
  entriesToStop: ProfileLaunchEntry[],
  killResult: KillResult | undefined,
  strandedConsentPrompts: number
) {
  const closedPaths = killResult?.closedPaths ?? []
  const entryAt = (appPath: string) =>
    entriesToStop.find((entry) => pathsEqual(entry.path, appPath))
  return {
    closePhaseRan: true as const,
    // Only what the kill closed. An attempt that found nothing at its path
    // (Codex on #1137) or found the app already gone (CodeRabbit) closed
    // nothing, and a second same-named exe gets no attempt at all (break-it
    // review of #879).
    closed: entriesToStop
      .filter((entry) => closedPaths.some((closedPath) => pathsEqual(closedPath, entry.path)))
      .map(getSwitchEntryName),
    failedCount: killResult?.failedCount,
    killFailures: killResult?.failures.map((failure) => {
      const entry = entryAt(failure.appPath)
      return entry ? { ...failure, appName: getSwitchEntryName(entry) } : failure
    }),
    // A switch can cancel a pending elevated handoff, which strands its consent
    // prompt. Without this the count dies here and the user is never told (#809).
    strandedConsentPrompts: strandedConsentPrompts || undefined
  }
}

/** The entries a launch started, and the ones it failed to start with why, by name (#879). */
function describeStartPhase(result: LaunchResult) {
  const outcomes = result.outcomes ?? []
  return {
    started: outcomes.filter((outcome) => outcome.status === 'started').map(getSwitchEntryName),
    failedToStart: outcomes
      .filter((outcome) => outcome.status === 'failed')
      .map((outcome) => ({ name: getSwitchEntryName(outcome), error: outcome.error }))
  }
}

export function registerLaunchHandlers(): void {
  handleWithSettleWindow('launch-profile', async (event, gameKey: string) => {
    // Not while this game's switch waits for its commit (#840): the store still
    // names the profile being left. Other games launch as before.
    const validationError = validateGameKey(gameKey) ?? getProfileSwitchLaunchRefusal(gameKey)
    if (validationError) {
      return validationError
    }

    const profileApps = buildActiveProfileLaunchEntries(gameKey)

    if (profileApps.length === 0) {
      return { success: false, error: 'No executable paths configured for this profile.' }
    }

    return launchProfileApps(event.sender, gameKey, profileApps)
  })

  // relaunch-missing-profile: re-launches only the subset of profile apps that
  // are not currently running. Useful after a crash or manual close of a single
  // companion app without wanting to restart the entire profile.
  handleWithSettleWindow('relaunch-missing-profile', async (event, gameKey: string) => {
    // Same as Launch above (#840).
    const validationError = validateGameKey(gameKey) ?? getProfileSwitchLaunchRefusal(gameKey)
    if (validationError) {
      return validationError
    }

    const allEntries = buildActiveProfileLaunchEntries(gameKey)

    if (allEntries.length === 0) {
      return { success: false, error: 'No executable paths configured for this profile.' }
    }

    // Mirrors launchProfileApps' own entry gate, and must run BEFORE the
    // registerActiveLaunch below: registerActiveLaunch overwrites per gameKey,
    // so registering while a launch sequence is already mid-flight would EVICT
    // that sequence's controller from the registry — this handler would then
    // bounce off launchProfileApps' gate and its finally would delete its own
    // controller, leaving the registry EMPTY while the first loop still runs,
    // unreachable by Close Apps (the #670 bug class via a new path). There is
    // no await between this check and the registration, so the event loop
    // makes the check-then-register pair atomic.
    //
    // Both halves are required: isAnyLaunchActive() covers a sequence already
    // inside launchProfileApps, while hasOtherActiveLaunchControllers() covers
    // another handler still in its PRE-launch window — registered, but not yet
    // in launchProfileApps, so activeLaunches is still empty (#716 review
    // finding, inverse window).
    if (isAnyLaunchActive() || hasOtherActiveLaunchControllers()) {
      return { success: false, error: 'Another profile is already launching.' }
    }

    // Registered BEFORE the tasklist scan below (not inside launchProfileApps,
    // which only runs after it) so a Close Apps click landing during that scan
    // has something to abort — otherwise the scan's await was a window where
    // the click was a no-op and the sequence still launched with a fresh,
    // un-aborted controller right after (#716, #670 residual).
    const launchController = registerActiveLaunch(gameKey)
    try {
      const { processNames } = await readRunningProcessNames()
      // Verified against the path, not the image name (#674). "Missing" is the
      // whole point of this handler, and a name-only reading of it made an app
      // that had crashed look present because something unrelated on the system
      // happened to share its exe name -- the exact situation the user reaches
      // for this action in.
      const runningPaths = await resolveRunningConfiguredPaths(
        processNames,
        allEntries.map((entry) => entry.path)
      )
      const missingEntries = allEntries.filter((entry) => !runningPaths.has(entry.path))

      if (missingEntries.length === 0) {
        return {
          success: true,
          message: 'All profile apps are already running.',
          launchedCount: 0,
          skippedCount: 0
        }
      }

      // `await` (not a bare `return`) matters here: it keeps the controller
      // registered until the sequence actually finishes, so the `finally`
      // below doesn't unregister it out from under a still-running launch
      // loop — which would make a Close Apps click during the loop itself a
      // no-op again.
      return await launchProfileApps(event.sender, gameKey, missingEntries, {
        controller: launchController
      })
    } finally {
      unregisterActiveLaunch(gameKey, launchController)
    }
  })

  ipcMain.handle(
    'get-profile-switch-diff',
    async (_event, gameKey: string, fromProfileId: string, toProfileId: string) => {
      const validationError = validateGameKey(gameKey)
      if (validationError) {
        return validationError
      }

      const profileIdValidationError = validateProfileIds(fromProfileId, toProfileId)
      if (profileIdValidationError) {
        return profileIdValidationError
      }

      // The same plan the switch acts on, so the dialog cannot describe a
      // different operation from the one it authorises (#876). By name, with
      // the ids the switch is confirmed by (#879).
      const plan = await planProfileSwitch(gameKey, fromProfileId, toProfileId)
      return describeProfileSwitchPlan(gameKey, plan)
    }
  )

  handleWithSettleWindow(
    'switch-profile-apps',
    async (
      event,
      gameKey: string,
      fromProfileId: string,
      toProfileId: string,
      // The apps the user confirmed the switch would close, by launch entry
      // identity, from the plan the dialog showed. A switch that asked nothing
      // sends none (#879, decision 6).
      confirmedEntryIds: unknown = []
    ) => {
      // Not while this game's last switch waits for its commit (#840): this one
      // would plan against the profile that switch is leaving.
      const validationError = validateGameKey(gameKey) ?? getProfileSwitchLaunchRefusal(gameKey)
      if (validationError) {
        return validationError
      }

      const profileIdValidationError = validateProfileIds(fromProfileId, toProfileId)
      if (profileIdValidationError) {
        return profileIdValidationError
      }

      if (
        !Array.isArray(confirmedEntryIds) ||
        !confirmedEntryIds.every((entryId) => typeof entryId === 'string')
      ) {
        return { success: false, error: 'Invalid argument' }
      }

      // Before anything is closed (#843). The entry builder below resolves an
      // unknown id to the first profile, so a target deleted after the menu was
      // drawn would close the outgoing apps and start some other profile's, and
      // the commit after it refuses the missing id: apps moved, profile
      // unchanged (#879 decision 5).
      if (!hasStoredNamedProfile(gameKey, toProfileId)) {
        return { success: false, error: 'That profile no longer exists.' }
      }

      // Mirrors launchProfileApps' own entry gate, and must run BEFORE the
      // registerActiveLaunch below — same eviction reasoning as the
      // relaunch-missing-profile handler above (#716 review finding), and the
      // same two-half gate: hasOtherActiveLaunchControllers() catches another
      // handler still in its pre-launch window, which isAnyLaunchActive()
      // cannot see (activeLaunches fills only once launchProfileApps starts).
      // Bailing out here also means the switch never kills the outgoing
      // profile's apps for a launch that could not proceed anyway. No await
      // sits between this check and the registration, so the pair is atomic.
      if (isAnyLaunchActive() || hasOtherActiveLaunchControllers()) {
        return { success: false, error: 'Another profile is already launching.' }
      }

      // The settle half of the same gate, also asked before anything is
      // closed (#875). Left to launchProfileApps, it refused the incoming
      // profile's start AFTER the kill phase below had closed the outgoing
      // profile's apps, and the renderer then skipped the save: apps closed,
      // nothing started, profile unchanged. The renderer's own copy of the
      // window cannot be relied on to prevent it, because main arms the window
      // after any attempted launch, failed spawns included.
      const settleRefusal = getLaunchSettleRefusal()
      if (settleRefusal) {
        return { success: false, error: settleRefusal }
      }

      // Registered BEFORE the pre-switch scan below — covers that scan, the
      // whole kill phase (killProfileApps can take seconds with WMI lookups),
      // and the post-stop scan, all of which run before the launch call. A
      // Close Apps click landing anywhere in that window used to find nothing
      // registered to abort (#716, #670 residual).
      const launchController = registerActiveLaunch(gameKey)
      // The game's active profile is the switch's from here, not only from
      // its claim (#1178); ended below, after the claim is taken.
      const endSwitch = beginProfileSwitch(gameKey)
      let switchClaim: string | undefined
      try {
        // The plan the dialog was built from, asked again now (#876), and
        // BEFORE anything is cancelled or closed, because the switch acts only
        // on what the user confirmed (#879, decision 6). An app that stopped
        // since the dialog is simply not closed; one that started since stops
        // the switch with nothing closed, and the renderer says so instead of
        // asking again. Leaving slots are matched by `{key, path}`, not by path
        // alone: two slots on one exe carry different `appArgs` (#357), so
        // moving an exe between slots is a stop and a start.
        const plan = await planProfileSwitch(gameKey, fromProfileId, toProfileId)
        if (!isProfileSwitchConfirmed(plan, confirmedEntryIds)) {
          return { success: false, changed: true, error: PROFILE_SWITCH_CHANGED_ERROR }
        }

        // The leaving slots' pending prompts die BEFORE anything of the incoming
        // profile starts. Left to `save-profile`, which the renderer only calls
        // once this handler has returned, they outlived the incoming launch,
        // which can wait ten seconds on each elevated app, and a Yes in that
        // window started an app of the profile being left with nothing to say
        // so (#873). `save-profile` stays the backstop for the switches the
        // renderer never sends here, and finds these already gone.
        //
        // Slot membership, the rule `save-profile` uses, not launch entries: a
        // slot whose path was cleared builds no entry, and its prompt would then
        // outlive the incoming launch after all (CodeRabbit on #1128). The plan
        // counts these prompts by the same rule (#876). Synchronous with the
        // plan's own read of them, so a prompt cannot be answered in between.
        const departedPromptCount = cancelDepartingHandoffs(
          gameKey,
          getNamedProfileLeavingKeys(gameKey, fromProfileId, toProfileId),
          { except: launchController }
        )
        const entriesToStop = plan.close
        let killResult: KillResult | undefined

        if (entriesToStop.length > 0) {
          // `except: launchController` is the self-abort-trap fix: without
          // it, this kill's own abortActiveLaunches(gameKey) call would
          // cancel the switch's OWN registration above — the switch would
          // then always report itself as cancelled, even with no Close Apps
          // click involved.
          // Whole entries, not `.map((entry) => entry.path)`. Flattening here is
          // what let the kill's handoff cancellation match by path and take out
          // a retained slot's consent prompt (Codex P2 on #842).
          killResult = await killProfileApps(gameKey, entriesToStop, {
            except: launchController
          })
        }

        // From here the store names a profile whose apps are being replaced,
        // until the row commits (#987 criterion 3, #840). Taken while this
        // switch's controller is still registered, so the two overlap and no
        // gap opens when the sequence ends. Every reply from here carries it,
        // through `closePhase`, for the row to give back if it does not commit.
        switchClaim = claimProfileSwitch(gameKey, event.sender, toProfileId)

        // Each killed host left its consent prompt on screen (#809), whether
        // the leaving cancel above or the kill phase got to it.
        const closePhase = {
          ...describeClosePhase(
            entriesToStop,
            killResult,
            departedPromptCount + (killResult?.strandedConsentPrompts ?? 0)
          ),
          switchClaim
        }

        const { processNames: processNamesAfterStop } = await readRunningProcessNames()
        // Re-verified rather than reusing the pre-switch answer: the kill phase
        // is exactly what this is measuring the effect of.
        const runningPathsAfterStop = await resolveRunningConfiguredPaths(
          processNamesAfterStop,
          plan.incoming.map((entry) => entry.path)
        )
        // The plan's own rule, against the state the kill phase left. A slot
        // whose exe was just stopped still starts with its own arguments.
        const entriesToStart = selectEntriesToStart(
          gameKey,
          plan.incoming,
          runningPathsAfterStop,
          entriesToStop
        )

        if (entriesToStart.length === 0) {
          // A Close Apps click during the pre-scan or the kill phase above
          // aborts launchController. When profile B has apps to start, the
          // launchProfileApps call below reports that abort as cancelled —
          // this early return must do the same (mirroring launchProfileApps'
          // exact cancelled shape), or a switch with nothing new to start
          // would return plain success and the renderer would commit the
          // profile switch the user just cancelled (#716 Codex P2).
          if (launchController.signal.aborted) {
            return {
              ...closePhase,
              success: false,
              cancelled: true,
              message: 'Launch cancelled: closed apps instead.',
              launchedCount: 0,
              skippedCount: 0
            }
          }

          return {
            ...closePhase,
            success: true,
            message: killResult?.message,
            launchedCount: 0,
            skippedCount: 0
          }
        }

        // Entries whose exe is missing are not starts, but they go to the launch
        // with the real ones, in profile order, so it names them as missing the
        // way a Launch does (#639). Alone they would fail the switch, and they
        // never get here alone: the early return above comes first.
        const startIds = new Set(entriesToStart.map(getProfileLaunchEntryId))
        const launchEntries = plan.incoming.filter(
          (entry) => startIds.has(getProfileLaunchEntryId(entry)) || !isValidExePath(entry.path)
        )

        // Sharing launchController here is what makes a Close Apps click
        // landing during the pre-switch scan or the kill phase above actually
        // stop profile B from launching — launchProfileApps checks the same
        // signal before it spawns anything.
        const launchResult = await launchProfileApps(event.sender, gameKey, launchEntries, {
          controller: launchController,
          // The store still says the OUTGOING profile is active at this point:
          // the renderer saves the new activeProfileId only after this call
          // returns. Naming the incoming profile is what lets the launch read
          // ITS tracking setting rather than the one being left behind (#591).
          profileId: toProfileId
        })

        // A failed start no longer undoes anything: the close phase ran, so the
        // renderer saves the switch and reports the failure (#879, decision 5).
        return {
          ...launchResult,
          ...closePhase,
          ...describeStartPhase(launchResult),
          failedCount: (launchResult.failedCount || 0) + (killResult?.failedCount || 0)
        }
      } catch (err) {
        // A throw reaches the row as a rejected invoke with no token in it, so
        // the row could never give this claim back.
        if (switchClaim) releaseProfileSwitch(gameKey, switchClaim)
        throw err
      } finally {
        endSwitch()
        unregisterActiveLaunch(gameKey, launchController)
        // The claim now waits on the row alone, so its clock starts here and
        // not when it was taken: the sequence above can run for minutes.
        if (switchClaim) armProfileSwitchBackstop(gameKey, switchClaim)
      }
    }
  )

  // The row gives back a switch's claim on any exit that does not reach the
  // commit: a late refusal, a cancel, a thrown error (#987). Only the claim the
  // token names, so a late release from an older switch frees nothing newer.
  ipcMain.handle('release-profile-switch', (_event, gameKey: unknown, token: unknown) => {
    if (validateGameKey(gameKey) || typeof token !== 'string') return
    releaseProfileSwitch(gameKey as string, token)
  })

  // Read once by the renderer at mount, after it subscribed to the push
  // (#987). A list remounted mid-launch starts from this, not from idle.
  ipcMain.handle('get-launch-state', () => getMainLaunchState())

  ipcMain.handle('get-running-apps', async () => {
    return getRunningApps()
  })

  // subscribe-running-apps / unsubscribe-running-apps use event.sender as the
  // subscriber identity so the processes module can push updates to the correct
  // WebContents without holding a direct reference to the window object.
  ipcMain.handle('subscribe-running-apps', async (event) => {
    return subscribeRunningApps(event.sender)
  })

  ipcMain.handle('unsubscribe-running-apps', (event) => {
    unsubscribeRunningApps(event.sender)
  })

  ipcMain.handle('kill-launched-apps', async (_event, gameKey?: string) => {
    if (gameKey !== undefined) {
      const validationError = validateGameKey(gameKey)
      if (validationError) {
        return validationError
      }
    }

    return killLaunchedApps(gameKey)
  })
}
