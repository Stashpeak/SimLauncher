import { isRecord } from '../utils'

/**
 * The summary the trusted import preview (#242) shows before an imported config
 * is applied: every executable path and every arguments string it would store,
 * plus how many entries the sanitizer dropped. Split out of `config.ts`, which
 * keeps the IPC handlers, when #861 added game arguments to it.
 */

export interface ConfigImportPreviewEntry {
  key: string
  path?: string
  args?: string
}

export interface ConfigImportPreviewSummary {
  changedKeys: string[]
  gamePaths: ConfigImportPreviewEntry[]
  appPaths: ConfigImportPreviewEntry[]
  trackedProcessPaths: ConfigImportPreviewEntry[]
  customAppArgs: ConfigImportPreviewEntry[]
  gameArgs: ConfigImportPreviewEntry[]
  droppedCount: number
  warnings: string[]
}

/**
 * Whether a raw profile carries game arguments the preview has to account for
 * (#861). A blank string is "no arguments", not an entry, as everywhere else;
 * anything else that is not a string is an entry the sanitizer will drop, so
 * it counts, or a valid value elsewhere would cancel it out of the dropped
 * count.
 */
function hasRawGameArgs(profile: Record<string, unknown>): boolean {
  const value = profile.gameArgs
  return value !== undefined && !(typeof value === 'string' && value.trim().length === 0)
}

function countImportedPreviewItems(config: Record<string, unknown>) {
  let count = 0
  const countRecordItems = (value: unknown) => {
    if (isRecord(value)) count += Object.keys(value).length
  }
  const countProfileItems = (profile: Record<string, unknown>) => {
    if (Array.isArray(profile.trackedProcessPaths)) count += profile.trackedProcessPaths.length
    if (hasRawGameArgs(profile)) count += 1
  }

  countRecordItems(config.gamePaths)
  countRecordItems(config.appPaths)
  countRecordItems(config.appArgs)

  if (isRecord(config.profiles)) {
    Object.values(config.profiles).forEach((profileEntry) => {
      if (!isRecord(profileEntry)) return

      // A flat legacy entry is itself the profile; an import may keep it flat
      // (`profileSetsMigrated: true`), so both shapes are counted.
      countProfileItems(profileEntry)

      if (Array.isArray(profileEntry.profiles)) {
        profileEntry.profiles.forEach((profile) => {
          if (isRecord(profile)) countProfileItems(profile)
        })
      }
    })
  }

  return count
}

/**
 * Every profile's game arguments, in both profile shapes, labelled the way the
 * tracked paths are (`game/profile`). Read from the SANITIZED config, so what
 * is listed is exactly what the import would store (#861).
 */
function collectGameArgsPreviews(profiles: unknown): ConfigImportPreviewEntry[] {
  if (!isRecord(profiles)) return []

  const entries: ConfigImportPreviewEntry[] = []
  Object.entries(profiles).forEach(([gameKey, profileEntry]) => {
    if (!isRecord(profileEntry)) return

    if (typeof profileEntry.gameArgs === 'string') {
      entries.push({ key: gameKey, args: profileEntry.gameArgs })
    }

    if (Array.isArray(profileEntry.profiles)) {
      profileEntry.profiles.forEach((profile) => {
        if (isRecord(profile) && typeof profile.gameArgs === 'string') {
          const profileName = typeof profile.name === 'string' ? `/${profile.name}` : ''
          entries.push({ key: `${gameKey}${profileName}`, args: profile.gameArgs })
        }
      })
    }
  })

  return entries
}

function collectTrackedProcessPathPreviews(profiles: unknown): ConfigImportPreviewEntry[] {
  if (!isRecord(profiles)) return []

  const entries: ConfigImportPreviewEntry[] = []
  Object.entries(profiles).forEach(([gameKey, profileEntry]) => {
    if (!isRecord(profileEntry)) return

    const addPaths = (paths: unknown, suffix = '') => {
      if (!Array.isArray(paths)) return
      paths.forEach((path) => {
        if (typeof path === 'string') entries.push({ key: `${gameKey}${suffix}`, path })
      })
    }

    addPaths(profileEntry.trackedProcessPaths)

    if (Array.isArray(profileEntry.profiles)) {
      profileEntry.profiles.forEach((profile) => {
        if (!isRecord(profile)) return
        const profileName = typeof profile.name === 'string' ? `/${profile.name}` : ''
        addPaths(profile.trackedProcessPaths, profileName)
      })
    }
  })

  return entries
}

export function buildImportPreviewSummary(
  rawConfig: Record<string, unknown>,
  supportedConfig: Record<string, unknown>
): ConfigImportPreviewSummary {
  const gamePaths = isRecord(supportedConfig.gamePaths)
    ? Object.entries(supportedConfig.gamePaths).flatMap(([key, path]) =>
        typeof path === 'string' ? [{ key, path }] : []
      )
    : []
  const appPaths = isRecord(supportedConfig.appPaths)
    ? Object.entries(supportedConfig.appPaths).flatMap(([key, path]) =>
        typeof path === 'string' ? [{ key, path }] : []
      )
    : []
  const customAppArgs = isRecord(supportedConfig.appArgs)
    ? Object.entries(supportedConfig.appArgs).flatMap(([key, args]) =>
        typeof args === 'string' ? [{ key, args }] : []
      )
    : []
  const trackedProcessPaths = collectTrackedProcessPathPreviews(supportedConfig.profiles)
  const gameArgs = collectGameArgsPreviews(supportedConfig.profiles)
  // Counted the same way as `countImportedPreviewItems`, entry for entry, so a
  // field added to one and not the other shows up as a phantom drop.
  const previewItemCount =
    gamePaths.length +
    appPaths.length +
    customAppArgs.length +
    trackedProcessPaths.length +
    gameArgs.length
  const droppedCount = Math.max(0, countImportedPreviewItems(rawConfig) - previewItemCount)
  const warnings =
    droppedCount > 0
      ? [`${droppedCount} unsupported or invalid path/argument entries were dropped.`]
      : []

  return {
    changedKeys: Object.keys(supportedConfig).sort(),
    gamePaths,
    appPaths,
    trackedProcessPaths,
    customAppArgs,
    gameArgs,
    droppedCount,
    warnings
  }
}
