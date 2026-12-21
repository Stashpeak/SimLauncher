import path from 'path'

import { BUILT_IN_UTILITIES, GAMES } from '../shared/domain/registries'
import { getPathDisplayName } from '../shared/path'
import type { ProfileLaunchEntry } from './processes/types'
import { getActiveProfileForGame, isUtilityEnabled } from './profiles'
import { getStoredStringRecord } from './store'
import { pathsEqual } from './utils'

/**
 * The name the app's own messages give a profile entry: the name set in
 * Settings, else the built-in name, else the exe's name without `.exe`. The
 * order the renderer's skip warning uses (`skippedLaunchEntries.ts`), so one app
 * is not called two things. Never the raw path or a slot key.
 *
 * Lives outside `profileSwitchPlan.ts`, where the switch's dialog and toast
 * first needed it (#879), because Close Apps needs it too (#1168), and
 * `processes/` cannot import the switch plan, which imports `processes/`.
 */
export function getLaunchEntryName(entry: Pick<ProfileLaunchEntry, 'key' | 'path'>): string {
  const configured = getStoredStringRecord('appNames')[entry.key]?.trim()
  const registered =
    BUILT_IN_UTILITIES.find((utility) => utility.key === entry.key)?.name ??
    GAMES.find((game) => game.key === entry.key)?.name
  const fileName = getPathDisplayName(entry.path).replace(/\.exe$/i, '')
  return configured || registered || fileName || entry.path
}

/**
 * The name a Close Apps failure gives the companion it could not close: the
 * slot's name, as the profile switch says it, whenever a slot in Settings points
 * at this exe. The 1.3.1 smoke saw one app called "osk.exe" by Close Apps and
 * "test osk" by the switch (#1168).
 *
 * The exe's file name, `.exe` included as before, only for a process no slot
 * points at: a curated helper such as Garage 61's telemetry agent, or a slot
 * whose path was changed since the app was launched. The switch falls back the
 * same way, since it maps a failure to a slot by path too.
 *
 * Two slots can point at one exe with their own names (#357), and a kill result
 * knows only the path. The slot the game's active profile enables wins, so a
 * row's Close Apps names the app the way that game's switch would. When that
 * does not settle it (no slot enabled there, or a tray close of a companion
 * several profiles share, which has no game), the exe name is used unless every
 * candidate slot would be called the same. Picking the first slot in config
 * order would be stable but arbitrary, and a confidently wrong custom name is
 * worse than the file name, which is at least true of every candidate.
 */
export function getCompanionName(appPath: string, gameKey?: string): string {
  const slotKeys = Object.entries(getStoredStringRecord('appPaths'))
    .filter(([, slotPath]) => pathsEqual(slotPath, appPath))
    .map(([key]) => key)
  const profile = gameKey ? getActiveProfileForGame(gameKey) : undefined
  const enabledKey = slotKeys.find((slotKey) => isUtilityEnabled(profile, slotKey))
  if (enabledKey) {
    return getLaunchEntryName({ key: enabledKey, path: appPath })
  }
  // One slot, or several that agree, names it; none, or several that disagree,
  // leaves the exe's name.
  const names = new Set(slotKeys.map((key) => getLaunchEntryName({ key, path: appPath })))
  return names.size === 1 ? [...names][0] : path.basename(appPath)
}
