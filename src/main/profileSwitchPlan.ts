import { PROFILE_SWITCH_CHANGED_MESSAGE } from '../shared/profileSwitch'
import type { UtilityStartWhen } from '../shared/domain/profile'
import { getLaunchEntryName } from './launchEntryNames'
import {
  buildNamedProfileLaunchEntries,
  getNamedProfileLeavingKeys,
  getProfileLaunchEntryId
} from './profiles'
import {
  getPendingHandoffsForSlots,
  isGameWatcherInSession,
  isLaunchAwaitingElevation,
  mayRunElevated,
  readRunningProcessNames,
  resolveRunningConfiguredPaths
} from './processes'
import type { ProfileLaunchEntry } from './processes'
import { getStoredStringRecord } from './store'
import { isValidExePath, normalizePathForComparison, pathsEqual } from './utils'

/** What a switch refused by `isProfileSwitchConfirmed` says: no re-ask loop (#879, decision 6). */
export const PROFILE_SWITCH_CHANGED_ERROR = PROFILE_SWITCH_CHANGED_MESSAGE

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
  /**
   * The incoming profile's companion entries the switch may start, the game's
   * own exe excluded. Outside a race that leaves out the apps that wait for the
   * game: they belong to the game watcher, which re-arms from the new profile
   * (#987).
   */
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
  /**
   * A leaving slot's prompt was answered while the plan read the process list.
   * Its app may then have started after the read, so the plan cannot say
   * whether it runs, and the switch must not act on it (#879).
   */
  promptSettledDuringScan: boolean
}

/**
 * One app of a plan as the renderer gets it: the identity it confirms by, the
 * name the dialog shows, and whether a close of it already failed for lack of
 * permission.
 */
export interface ProfileSwitchPlanApp {
  id: string
  name: string
  elevated?: boolean
}

/**
 * The plan as the switch's confirmation reads it (#879). `promptSettledDuringScan`
 * is passed on, because the preview has the same blind spot as the switch: it
 * may not see an app whose prompt was answered while it scanned, and the row
 * then has to ask main rather than save bare.
 */
export interface ProfileSwitchPreview {
  close: ProfileSwitchPlanApp[]
  cancelPrompts: ProfileSwitchPlanApp[]
  start: ProfileSwitchPlanApp[]
  promptSettledDuringScan?: true
}

/**
 * The name the switch's dialog and toast give an app. The same function Close
 * Apps names a companion by, so one app is not called two things (#1168).
 */
export const getSwitchEntryName = getLaunchEntryName

/** The plan in the terms the renderer shows it in, with the ids it confirms by. */
export function describeProfileSwitchPlan(
  gameKey: string,
  plan: ProfileSwitchPlan
): ProfileSwitchPreview {
  const describe = (entry: Pick<ProfileLaunchEntry, 'key' | 'path'>): ProfileSwitchPlanApp => ({
    id: getProfileLaunchEntryId(entry),
    name: getSwitchEntryName(entry)
  })
  return {
    close: plan.close.map((entry) => ({
      ...describe(entry),
      ...(mayRunElevated(gameKey, entry.path) ? { elevated: true } : {})
    })),
    cancelPrompts: plan.cancelPrompts.map(describe),
    start: plan.start.map(describe),
    ...(plan.promptSettledDuringScan ? { promptSettledDuringScan: true as const } : {})
  }
}

/**
 * Whether the switch may act on `plan` given what the user confirmed (#879,
 * decision 6). Every app it would close or whose prompt it would cancel must be
 * among the confirmed ones, matched by launch entry identity (slot key plus
 * path), so an app that stopped since the dialog is simply not closed, and one
 * that started since stops the switch before anything closes. A switch that
 * asked nothing confirmed nothing, so anything to close stops it too.
 */
export function isProfileSwitchConfirmed(
  plan: ProfileSwitchPlan,
  confirmedEntryIds: readonly string[]
): boolean {
  if (plan.promptSettledDuringScan) return false
  const confirmed = new Set(confirmedEntryIds)
  return [...plan.close, ...plan.cancelPrompts].every((entry) =>
    confirmed.has(getProfileLaunchEntryId(entry))
  )
}

/**
 * A profile's companion entries for a switch, optionally for one phase of a
 * launch (#987). The game's own exe is left out: a switch never closes or
 * restarts the game, whatever either profile says.
 */
export function getSwitchEntries(
  gameKey: string,
  profileId: string,
  phase?: UtilityStartWhen
): ProfileLaunchEntry[] {
  const gamePath = getStoredStringRecord('gamePaths')[gameKey]
  return buildNamedProfileLaunchEntries(gameKey, profileId, phase).filter(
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
  // Every incoming entry decides what leaves, so an app both profiles share
  // stays running. Only the start list leaves out the apps that wait for the
  // game while no race runs (#987).
  const incomingAll = getSwitchEntries(gameKey, toProfileId)
  const incoming = isGameWatcherInSession(gameKey)
    ? incomingAll
    : getSwitchEntries(gameKey, toProfileId, 'launch')
  const incomingIds = new Set(incomingAll.map(getProfileLaunchEntryId))
  const leaving = outgoing.filter((entry) => !incomingIds.has(getProfileLaunchEntryId(entry)))
  const leavingKeys = getNamedProfileLeavingKeys(gameKey, fromProfileId, toProfileId)
  // Read before the scan as well as after it. A prompt answered in between
  // starts its app after the process list was read and leaves the pending set
  // before the second read, so the plan would see it neither running nor
  // waiting, and the switch would leave it running unasked (#879).
  const promptsBeforeScan = getPendingHandoffsForSlots(gameKey, leavingKeys)

  const { processNames } = await readRunningProcessNames()
  const runningPaths = await resolveRunningConfiguredPaths(
    processNames,
    [...outgoing, ...incoming].map((entry) => entry.path)
  )

  const close = leaving.filter((entry) => runningPaths.has(entry.path))
  const closingKeys = new Set(close.map((entry) => entry.key))
  const pendingPrompts = getPendingHandoffsForSlots(gameKey, leavingKeys)
  const pendingKeys = new Set(pendingPrompts.map((handoff) => handoff.appKey))
  const cancelPrompts = pendingPrompts
    .filter((handoff) => !closingKeys.has(handoff.appKey))
    .map((handoff) => ({ key: handoff.appKey, path: handoff.appPath }))

  return {
    incoming,
    close,
    cancelPrompts,
    start: selectEntriesToStart(gameKey, incoming, runningPaths, close),
    promptSettledDuringScan: promptsBeforeScan.some(
      (handoff) => !pendingKeys.has(handoff.appKey) && !closingKeys.has(handoff.appKey)
    )
  }
}
