import { getActiveStoredProfile, getStoredProfiles, type StoredProfile } from '../profiles'
import { getStoredStringRecord } from '../store'
import {
  getExeName,
  isBareExeName,
  isTrackableSecondaryExe,
  isValidExePath,
  normalizePathForComparison
} from '../utils'

/**
 * What a running process is to the row it is filed under (#874, #932, #946).
 *
 * `game` is the game itself in any of its forms: the executable SimLauncher
 * launched as the game, the configured game path, and everything under
 * "Secondary executables to watch". `companion` is everything else the row
 * surfaces, which is what the strip draws and what Close Apps may close.
 *
 * Decided in main because main is the only side that knows what it launched as
 * the game. The renderer used to work it out by comparing each entry against
 * the CURRENTLY configured game path, so repointing the path mid-session filed
 * the running game as its own companion (#874), and a secondary the user had
 * named off Task Manager, which can never equal a path, showed as a companion
 * chip next to a dark status dot (#946).
 */
export type RunningAppRole = 'game' | 'companion'

/**
 * A predicate answering "is this process one of these secondary executables",
 * built once so a caller asking about many processes resolves the list once.
 *
 * Both shapes the list holds are honoured, by what each one means:
 * - A **bare image name** (`acs.exe`, typed off Task Manager as the phantom-exit
 *   warning asks) names the game under that image, wherever it lives. Any
 *   process with that name matches, path-scoped or not.
 * - A **path** (stored by Browse) names one file. A path-scoped process matches
 *   only at that path, so an unrelated `acs.exe` elsewhere on disk is not the
 *   game. A NAME-scoped process (a curated `/IM` target, or an unclosed record
 *   that carries an image name) matches by image name, because a kill by name
 *   would reach the process at the configured path too.
 *
 * Takes `unknown` entries because a legacy or hand-edited config can hold
 * anything in `trackedProcessPaths`; entries are held to the same shape rule
 * the running poll and auto-close use (`isTrackableSecondaryExe`).
 */
export function createSecondaryMatcher(entries: unknown): (processPath: string) => boolean {
  const list: unknown[] = Array.isArray(entries) ? entries : []
  const bareNames = new Set<string>()
  const pathKeys = new Set<string>()
  const pathNames = new Set<string>()

  list.filter(isTrackableSecondaryExe).forEach((entry) => {
    if (isBareExeName(entry)) {
      bareNames.add(getExeName(entry))
      return
    }
    pathKeys.add(normalizePathForComparison(entry as string))
    pathNames.add(getExeName(entry))
  })

  return (processPath: string) => {
    const exeName = getExeName(processPath)
    if (!exeName) {
      return false
    }
    if (isBareExeName(processPath)) {
      return bareNames.has(exeName) || pathNames.has(exeName)
    }
    return bareNames.has(exeName) || pathKeys.has(normalizePathForComparison(processPath))
  }
}

/**
 * The secondary-executable matcher for one profile's own list.
 */
export function getProfileSecondaryMatcher(
  profile: StoredProfile | undefined
): (processPath: string) => boolean {
  return createSecondaryMatcher(profile?.trackedProcessPaths)
}

/**
 * One matcher over every given profile's secondaries, for the kill path, which
 * holds them to the never-a-target rule across profiles the way it holds every
 * configured game path (#932).
 */
export function createConfiguredSecondaryMatcher(
  profiles: (StoredProfile | undefined)[]
): (processPath: string) => boolean {
  return createSecondaryMatcher(
    profiles.flatMap((profile) =>
      Array.isArray(profile?.trackedProcessPaths) ? profile.trackedProcessPaths : []
    )
  )
}

/**
 * Resolves the role of a surfaced entry for the running poll. A process is the
 * game when it was launched (or configured) as the game, or when its row's
 * profile lists it under "Secondary executables to watch". Matchers are built
 * lazily, once per game key per tick.
 *
 * `launchedAsGame` is what the caller already knows from its own record: the
 * launch's `isGame`, which does not move when the game path is edited
 * mid-session (#874), or, for an entry found through the config, whether it is
 * the configured game path.
 */
export function createRoleResolver(
  getProfile: (gameKey: string) => StoredProfile | undefined
): (gameKey: string, processPath: string, launchedAsGame: boolean) => RunningAppRole {
  const matchers = new Map<string, (processPath: string) => boolean>()
  return (gameKey, processPath, launchedAsGame) => {
    if (launchedAsGame) {
      return 'game'
    }
    let matcher = matchers.get(gameKey)
    if (!matcher) {
      matcher = getProfileSecondaryMatcher(getProfile(gameKey))
      matchers.set(gameKey, matcher)
    }
    return matcher(processPath) ? 'game' : 'companion'
  }
}

// Normalized full paths of every configured game executable, across all
// profiles. A game must NEVER be a kill target — not via a companion target, and
// not via a runningProcesses entry whose cached isGame flag is unreliable (the
// same exe launched under a non-owning profile is recorded isGame=false). Match
// by full PATH, not basename: two games — or a game and a utility — can share a
// basename, and a basename filter would wrongly drop legitimate companions (#519).
export function getConfiguredGameExePaths(): Set<string> {
  const gamePaths = getStoredStringRecord('gamePaths')
  const gameExePaths = new Set<string>()
  Object.values(gamePaths || {}).forEach((gamePath) => {
    if (isValidExePath(gamePath)) {
      gameExePaths.add(normalizePathForComparison(gamePath))
    }
  })
  return gameExePaths
}

// Every "Secondary executables to watch" entry, across every profile's active
// set, as one matcher. Everything in that list is the game under another name,
// path or bare image name alike, so it is held to the same never-a-target rule
// as a configured game path and for the same reason it spans profiles: another
// profile listing the same exe as a companion must not be able to close a
// running game (#932, decision of 2026-10-11, point 1). The hazard that settled
// it: AC with Content Manager as the game path and `acs.exe` added with Browse,
// which stores a full path and was a Close Apps target, so Close Apps ended the
// race.
export function getConfiguredSecondaryMatcher(): (processPath: string) => boolean {
  return createConfiguredSecondaryMatcher(
    Object.values(getStoredProfiles() || {}).map(getActiveStoredProfile)
  )
}

// The guard every pass over `runningProcesses` applies before treating an entry
// as a companion: launched as the game, at a configured game path, or listed as
// a secondary executable by any profile. Built per call so both sets reflect the
// config as it is now, which is the config the user is looking at.
export function createLaunchedGameGuard(): (appProcess: {
  isGame: boolean
  path: string
}) => boolean {
  const gameExePaths = getConfiguredGameExePaths()
  const isConfiguredSecondary = getConfiguredSecondaryMatcher()
  return (appProcess) =>
    appProcess.isGame ||
    gameExePaths.has(normalizePathForComparison(appProcess.path)) ||
    isConfiguredSecondary(appProcess.path)
}
