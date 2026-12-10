import { buildNamedProfileLaunchEntries, getProfileLaunchEntryId } from './profiles'
import {
  isLaunchAwaitingElevation,
  readRunningProcessNames,
  resolveRunningConfiguredPaths
} from './processes'
import type { ProfileLaunchEntry } from './processes'
import { getStoredStringRecord } from './store'
import { getExeName, pathsEqual } from './utils'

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
   * Leaving entries still behind their own consent prompt. Present, so the
   * switch cancels the prompt, which strands it on screen (#809).
   */
  cancelPrompts: ProfileLaunchEntry[]
  /** Incoming entries that are not running, or whose exe the switch closes. */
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
 * An entry whose exe the switch closes starts even when that exe is running:
 * same exe in another slot (#357) means other arguments, so the running process
 * is replaced. Matched by `{key, path}`, never by path alone, for the same
 * reason.
 */
export function selectEntriesToStart(
  gameKey: string,
  incoming: ProfileLaunchEntry[],
  runningPaths: Set<string>,
  closing: ProfileLaunchEntry[]
): ProfileLaunchEntry[] {
  const closedExeNames = new Set(closing.map((entry) => getExeName(entry.path)))
  return incoming.filter(
    (entry) =>
      !isLaunchAwaitingElevation(gameKey, entry.key, entry.path) &&
      (closedExeNames.has(getExeName(entry.path)) || !runningPaths.has(entry.path))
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
  const cancelPrompts = leaving.filter(
    (entry) =>
      !runningPaths.has(entry.path) && isLaunchAwaitingElevation(gameKey, entry.key, entry.path)
  )

  return {
    incoming,
    close,
    cancelPrompts,
    start: selectEntriesToStart(gameKey, incoming, runningPaths, close)
  }
}
