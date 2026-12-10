import {
  buildNamedProfileLaunchEntries,
  getNamedProfileLeavingKeys,
  getProfileLaunchEntryId
} from './profiles'
import {
  getPendingHandoffsForSlots,
  isLaunchAwaitingElevation,
  readRunningProcessNames,
  resolveRunningConfiguredPaths
} from './processes'
import type { ProfileLaunchEntry } from './processes'
import { getStoredStringRecord } from './store'
import { isValidExePath, normalizePathForComparison, pathsEqual } from './utils'

/**
 * What a profile switch will do, answered once for both the dialog that asks
 * about it and the action that carries it out (#876).
 *
 * The two used to answer separately and disagree: `get-profile-switch-diff`
 * counted only the apps the incoming profile ADDED, while `switch-profile-apps`
 * started every app it enables that was not running. Two profiles sharing three
 * apps that were not running asked about one start and performed four.
 *
 * The rule is the action's (decision of 2026-12-08, recorded on #879): every
 * app the new profile enables that is not running starts, a shared one the
 * user closed by hand included. An app still behind its own consent prompt,
 * matched by game, slot and path, counts as present: it is about to start, and
 * starting it again would raise a second prompt (#873).
 */
export interface ProfileSwitchPlan {
  /** The incoming profile's companion entries, the game's own exe excluded. */
  incoming: ProfileLaunchEntry[]
  /** Leaving entries that are running now. The switch closes them. */
  close: ProfileLaunchEntry[]
  /**
   * Leaving slots still behind a consent prompt. Present, so the switch cancels
   * the prompt, which strands it on screen (#809). By slot, the rule the
   * cancel itself uses.
   */
  cancelPrompts: Pick<ProfileLaunchEntry, 'key' | 'path'>[]
  /**
   * Incoming entries the switch starts: not running, or replaced because the
   * switch closes their exe, and able to start at all. Neither one behind its
   * own prompt nor one whose exe is missing is a start.
   */
  start: ProfileLaunchEntry[]
}

/**
 * A profile's companion entries for a switch. The game's own exe is left out:
 * a switch never closes or restarts the game, whatever either profile says.
 */
export function getSwitchEntries(gameKey: string, profileId: string): ProfileLaunchEntry[] {
  const gamePath = getStoredStringRecord('gamePaths')[gameKey]
  return buildNamedProfileLaunchEntries(gameKey, profileId).filter(
    (entry) => !gamePath || !pathsEqual(entry.path, gamePath)
  )
}

/**
 * The incoming entries a switch starts, given what is running at the moment of
 * asking and which entries it closes.
 *
 * Shared by the plan, which asks before anything closes, and by the action,
 * which asks again after its kill phase, because that phase is what it has to
 * measure. Same rule both times, so the two can only differ by what changed in
 * between.
 *
 * - An entry at a path the switch closes starts even when that path still
 *   reads as running: same exe in another slot (#357) means other arguments,
 *   so the process is replaced. By path, the way the kill is scoped: a
 *   same-named exe elsewhere is not closed, so it is not replaced either.
 * - An entry whose exe is missing is not a start. `launchProfileApps` skips it
 *   as missing, and when it is the only one the launch fails, so counting it
 *   promised a start the switch could never make and kept the switch from
 *   committing (break-it review of #876).
 */
export function selectEntriesToStart(
  gameKey: string,
  incoming: ProfileLaunchEntry[],
  runningPaths: Set<string>,
  closing: ProfileLaunchEntry[]
): ProfileLaunchEntry[] {
  const closedPaths = new Set(closing.map((entry) => normalizePathForComparison(entry.path)))
  return incoming.filter(
    (entry) =>
      isValidExePath(entry.path) &&
      !isLaunchAwaitingElevation(gameKey, entry.key, entry.path) &&
      (closedPaths.has(normalizePathForComparison(entry.path)) || !runningPaths.has(entry.path))
  )
}

/**
 * Plan a switch from `fromProfileId` to `toProfileId` against what is running
 * now. Running is verified by path, not by image name, or a same-named stranger
 * would count as a slot that is running (#674).
 */
export async function planProfileSwitch(
  gameKey: string,
  fromProfileId: string,
  toProfileId: string
): Promise<ProfileSwitchPlan> {
  const outgoing = getSwitchEntries(gameKey, fromProfileId)
  const incoming = getSwitchEntries(gameKey, toProfileId)
  const incomingIds = new Set(incoming.map(getProfileLaunchEntryId))
  const leaving = outgoing.filter((entry) => !incomingIds.has(getProfileLaunchEntryId(entry)))

  const { processNames } = await readRunningProcessNames()
  const runningPaths = await resolveRunningConfiguredPaths(
    processNames,
    [...outgoing, ...incoming].map((entry) => entry.path)
  )

  const close = leaving.filter((entry) => runningPaths.has(entry.path))
  const closingKeys = new Set(close.map((entry) => entry.key))
  const cancelPrompts = getPendingHandoffsForSlots(
    gameKey,
    getNamedProfileLeavingKeys(gameKey, fromProfileId, toProfileId)
  )
    .filter((handoff) => !closingKeys.has(handoff.appKey))
    .map((handoff) => ({ key: handoff.appKey, path: handoff.appPath }))

  return {
    incoming,
    close,
    cancelPrompts,
    start: selectEntriesToStart(gameKey, incoming, runningPaths, close)
  }
}
