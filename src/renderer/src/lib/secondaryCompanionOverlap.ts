import {
  getPathComparisonKey,
  getPathDisplayName,
  isBareExeName,
  normalizeConfiguredExePath
} from '../../../shared/path'

/**
 * The "Secondary executables to watch" entries of a profile that are also one
 * of that profile's enabled companion apps (#932, decision of 2026-10-11,
 * point 3).
 *
 * Everything in that list is treated as the game: auto-close waits for it to
 * exit, and Close Apps never closes it. A companion filed there therefore keeps
 * the session reading as alive after the game exits, so auto-close silently
 * never fires, and Close Apps leaves that companion running. Nothing at
 * runtime can tell this apart from a real secondary, which is why the warning
 * lives at save time instead.
 *
 * Matched the way main matches a secondary (`createSecondaryMatcher` in
 * src/main/processes/gameIdentity.ts): a bare image name catches a companion
 * with that image name wherever it lives, a path catches only the companion at
 * that path. Returns display names, each once, in list order.
 *
 * Every value is compared in the form the store will save it in
 * (`normalizeConfiguredExePath`), so a path pasted with Explorer's "Copy as
 * path" quotes still matches (Codex P2 on #1095): the store strips those
 * quotes, so the saved entry does collide at runtime.
 */
/**
 * The comparison key for one overlap check. `getPathComparisonKey` plus the
 * `.` and `..` folding main gets from `path.resolve` in
 * `normalizePathForComparison`: `C:/Tools/SimHub/./SimHubWPF.exe` is saved as
 * typed and matches the companion at runtime, so the save-time check has to see
 * it too (CodeRabbit on #1095). Local on purpose: the shared key also feeds
 * GameList's icon lookup, which this must not change.
 */
function getOverlapKey(value: string): string {
  const segments: string[] = []
  getPathComparisonKey(value)
    .split('\\')
    .forEach((segment) => {
      if (segment === '.') {
        return
      }
      if (segment === '..') {
        // Never above the drive or share root, as path.resolve.
        if (segments.length > 1) {
          segments.pop()
        }
        return
      }
      segments.push(segment)
    })
  return segments.join('\\')
}

export function findSecondaryCompanionOverlaps(
  trackedProcessPaths: string[],
  companionPaths: string[]
): string[] {
  const companions = companionPaths
    .map(normalizeConfiguredExePath)
    .filter((companionPath) => companionPath.length > 0)
  const companionKeys = new Set(companions.map(getOverlapKey))
  const companionNames = new Set(
    companions.map((companionPath) => getPathDisplayName(companionPath).toLowerCase())
  )
  const overlaps: string[] = []

  trackedProcessPaths.map(normalizeConfiguredExePath).forEach((entry) => {
    const name = getPathDisplayName(entry)
    if (!name) {
      return
    }
    const matches = isBareExeName(entry)
      ? companionNames.has(name.toLowerCase())
      : companionKeys.has(getOverlapKey(entry))
    if (matches && !overlaps.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
      overlaps.push(name)
    }
  })

  return overlaps
}

/**
 * The toast a successful profile save shows. A save is never refused over an
 * overlap: the setup can be deliberate, and refusing it would break a profile
 * that works. It is only named, so the user knows why auto-close will not fire
 * for it.
 */
export function getProfileSavedToast(
  trackedProcessPaths: string[],
  utilities: { id: string; enabled: boolean }[],
  appPaths: Record<string, string>
): { message: string; type: 'success' | 'warn'; duration?: number } {
  const companionPaths = utilities
    .filter((utility) => utility.enabled)
    .map((utility) => appPaths[utility.id] ?? '')
  const overlaps = findSecondaryCompanionOverlaps(trackedProcessPaths, companionPaths)
  if (overlaps.length === 0) {
    return { message: 'Profile saved!', type: 'success', duration: 2500 }
  }

  const one = overlaps.length === 1
  return {
    message: `Profile saved. ${overlaps.join(', ')} ${one ? 'is' : 'are'} also ${one ? 'a companion app' : 'companion apps'} in this profile. Secondary executables are treated as the game, so auto-close waits for ${one ? 'it' : 'them'} to exit and Close Apps leaves ${one ? 'it' : 'them'} running.`,
    type: 'warn'
  }
}
