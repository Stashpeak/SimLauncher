import { ipcMain, type IpcMainInvokeEvent } from 'electron'

import {
  buildActiveProfileLaunchEntries,
  buildNamedProfileLaunchEntries,
  getNamedProfileLeavingKeys,
  getProfileLaunchEntryId,
  hasStoredNamedProfile
} from '../profiles'
import {
  type KillResult,
  cancelDepartingHandoffs,
  getLaunchSettleRefusal,
  getLaunchSettleRemainingMs,
  getRunningApps,
  hasOtherActiveLaunchControllers,
  isAnyLaunchActive,
  killLaunchedApps,
  killProfileApps,
  launchProfileApps,
  readRunningProcessNames,
  registerActiveLaunch,
  resolveRunningConfiguredPaths,
  subscribeRunningApps,
  unregisterActiveLaunch,
  unsubscribeRunningApps
} from '../processes'
import { KNOWN_GAME_KEYS, getStoredStringRecord } from '../store'
import { getExeName, pathsEqual } from '../utils'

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

export function registerLaunchHandlers(): void {
  handleWithSettleWindow('launch-profile', async (event, gameKey: string) => {
    const validationError = validateGameKey(gameKey)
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
    const validationError = validateGameKey(gameKey)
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

      const gamePaths = getStoredStringRecord('gamePaths')
      const gamePath = gamePaths[gameKey]
      const { processNames } = await readRunningProcessNames()

      // The game executable itself is excluded from the diff: it is always
      // left running across a profile switch because the switch only concerns
      // companion utilities (SimHub, CrewChief, etc.), not the game itself.
      const utilityEntries = (profileId: string) =>
        buildNamedProfileLaunchEntries(gameKey, profileId).filter(
          (entry) => !gamePath || !pathsEqual(entry.path, gamePath)
        )

      const fromEntries = utilityEntries(fromProfileId)
      const toEntries = utilityEntries(toProfileId)
      const toEntryIds = new Set(toEntries.map(getProfileLaunchEntryId))
      const fromEntryIds = new Set(fromEntries.map(getProfileLaunchEntryId))
      // Both counts below are shown to the user in a confirmation dialog, so a
      // name-only reading of "running" put numbers in front of them that no
      // configured app backed: "stop 2 app(s)" for slots nothing was running,
      // and "start 0" for slots that were not running at all (#674). One
      // enumeration answers for both sides of the diff.
      const runningPaths = await resolveRunningConfiguredPaths(
        processNames,
        [...fromEntries, ...toEntries].map((entry) => entry.path)
      )
      // Slots that leave the profile and are currently running need to be
      // stopped. Match on `{key, path}` so a slot whose key changes (different
      // args) still counts as a stop even when the exe path is unchanged.
      const stopping = fromEntries.filter(
        (entry) => !toEntryIds.has(getProfileLaunchEntryId(entry)) && runningPaths.has(entry.path)
      )
      const stoppedExeNames = new Set(stopping.map((entry) => getExeName(entry.path)))
      const toStopCount = stopping.length
      // A slot that newly enters the profile needs a start when either it isn't
      // running, or its image is about to be stopped above (same exe, different
      // key — the incoming slot still needs its own args, so the running process
      // must be replaced).
      const toStartCount = toEntries.filter(
        (entry) =>
          !fromEntryIds.has(getProfileLaunchEntryId(entry)) &&
          (stoppedExeNames.has(getExeName(entry.path)) || !runningPaths.has(entry.path))
      ).length

      return { toStopCount, toStartCount }
    }
  )

  handleWithSettleWindow(
    'switch-profile-apps',
    async (event, gameKey: string, fromProfileId: string, toProfileId: string) => {
      const validationError = validateGameKey(gameKey)
      if (validationError) {
        return validationError
      }

      const profileIdValidationError = validateProfileIds(fromProfileId, toProfileId)
      if (profileIdValidationError) {
        return profileIdValidationError
      }

      // Before anything is closed (#843). The entry builder below resolves an
      // unknown id to the first profile, so a target deleted after the menu was
      // drawn would close the outgoing apps and start some other profile's, and
      // the commit after it refuses the missing id: apps moved, profile
      // unchanged (#879 decision 5).
      if (!hasStoredNamedProfile(gameKey, toProfileId)) {
        return { success: false, error: 'That profile no longer exists.' }
      }

      const gamePaths = getStoredStringRecord('gamePaths')
      const gamePath = gamePaths[gameKey]

      const fromEntries = buildNamedProfileLaunchEntries(gameKey, fromProfileId).filter(
        (entry) => !gamePath || !pathsEqual(entry.path, gamePath)
      )
      const toEntries = buildNamedProfileLaunchEntries(gameKey, toProfileId).filter(
        (entry) => !gamePath || !pathsEqual(entry.path, gamePath)
      )
      // Match on `{key, path}` rather than path alone. After the #357
      // key-based arg refactor, `customapp1` and `customapp2` pointing at
      // the same exe legitimately carry different `appArgs`, so a slot
      // move must still trigger a stop + relaunch even though the path is
      // unchanged.
      const toEntryIds = new Set(toEntries.map(getProfileLaunchEntryId))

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
      try {
        // The leaving slots' pending prompts die BEFORE anything of the incoming
        // profile starts. Left to `save-profile`, which the renderer only calls
        // once this handler has returned, they outlived the incoming launch,
        // which can wait ten seconds on each elevated app, and a Yes in that
        // window started an app of the profile being left with nothing to say
        // so (#873). `save-profile` stays the backstop for the switches the
        // renderer never sends here, and finds these already gone.
        //
        // Slot membership, the rule `save-profile` uses, not the launch entries
        // above: a slot whose path was cleared builds no entry, and its prompt
        // would then outlive the incoming launch after all (CodeRabbit on #1128).
        const departedPromptCount = cancelDepartingHandoffs(
          gameKey,
          getNamedProfileLeavingKeys(gameKey, fromProfileId, toProfileId),
          { except: launchController }
        )
        const { processNames: processNamesBeforeSwitch } = await readRunningProcessNames()

        // Path-verified, and it has to be, or this action and the dialog that
        // announced it disagree: `get-profile-switch-diff` counts the same slots
        // the same way (#674).
        const runningPathsBeforeSwitch = await resolveRunningConfiguredPaths(
          processNamesBeforeSwitch,
          fromEntries.map((entry) => entry.path)
        )
        const entriesToStop = fromEntries.filter(
          (entry) =>
            !toEntryIds.has(getProfileLaunchEntryId(entry)) &&
            runningPathsBeforeSwitch.has(entry.path)
        )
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

        // Each killed host left its consent prompt on screen (#809), whether
        // the leaving cancel above or the kill phase got to it.
        const strandedConsentPrompts =
          departedPromptCount + (killResult?.strandedConsentPrompts ?? 0) || undefined

        const { processNames: processNamesAfterStop } = await readRunningProcessNames()
        // Re-verified rather than reusing the pre-switch answer: the kill phase
        // is exactly what this is measuring the effect of.
        const runningPathsAfterStop = await resolveRunningConfiguredPaths(
          processNamesAfterStop,
          toEntries.map((entry) => entry.path)
        )
        // If we just stopped a slot pointing at the same exe (different key
        // and args), the incoming slot still needs to start with its own
        // args — treat that exe as "needs to launch" regardless of post-kill
        // state. Without this, a same-exe key swap would skip the relaunch and
        // leave the old args active.
        const stoppedExeNames = new Set(entriesToStop.map((entry) => getExeName(entry.path)))
        const entriesToStart = toEntries.filter(
          (entry) =>
            stoppedExeNames.has(getExeName(entry.path)) || !runningPathsAfterStop.has(entry.path)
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
              success: false,
              cancelled: true,
              message: 'Launch cancelled: closed apps instead.',
              launchedCount: 0,
              skippedCount: 0,
              failedCount: killResult?.failedCount,
              killFailures: killResult?.failures,
              strandedConsentPrompts
            }
          }

          return {
            success: true,
            message: killResult?.message,
            launchedCount: 0,
            skippedCount: 0,
            failedCount: killResult?.failedCount,
            killFailures: killResult?.failures,
            strandedConsentPrompts
          }
        }

        // Sharing launchController here is what makes a Close Apps click
        // landing during the pre-switch scan or the kill phase above actually
        // stop profile B from launching — launchProfileApps checks the same
        // signal before it spawns anything.
        const launchResult = await launchProfileApps(event.sender, gameKey, entriesToStart, {
          controller: launchController,
          // The store still says the OUTGOING profile is active at this point:
          // the renderer saves the new activeProfileId only after this call
          // returns. Naming the incoming profile is what lets the launch read
          // ITS tracking setting rather than the one being left behind (#591).
          profileId: toProfileId
        })

        return {
          ...launchResult,
          failedCount: (launchResult.failedCount || 0) + (killResult?.failedCount || 0),
          killFailures: killResult?.failures,
          // A switch can cancel a pending elevated handoff, which strands its
          // consent prompt. Without this the count dies here and the user is
          // never told (#809).
          strandedConsentPrompts
        }
      } finally {
        unregisterActiveLaunch(gameKey, launchController)
      }
    }
  )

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
