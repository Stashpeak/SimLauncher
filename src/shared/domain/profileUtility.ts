/**
 * The one rule for rebuilding a profile's utility entry (#987).
 *
 * A utility entry used to be `{ id, enabled }` and nothing else, so every place
 * that copies one wrote those two fields out by hand: the store's sanitizer,
 * the editor's load, Settings sync and save. A new field on the entry then
 * survives the places that spread and dies in the ones that rebuild, and which
 * is which is not visible from the type. `startWhen` is the first such field:
 * lose it once and an app that waits for the game silently starts with Launch
 * again. Every rebuild goes through `toProfileUtility`, so the next field is
 * added here once.
 *
 * Shared because the renderer rebuilds entries for the editor and the store
 * sanitizes them on every save, import and export: two copies would be two
 * rules.
 */

import { isRecord } from './guards'
import type { ProfileUtility } from './profile'

/**
 * Whether this entry waits for the game's own process. Only the exact string
 * counts: absent, 'launch' and anything malformed all mean "start with Launch",
 * which is what every profile did before #987, so an existing or damaged
 * profile can never be read as consent to wait.
 */
export function isGameRunningUtility(utility: { startWhen?: unknown }): boolean {
  return utility.startWhen === 'gameRunning'
}

/**
 * A fresh entry carrying every field a utility entry has. 'launch' is stored
 * as absence, so the 1.3.1 shape stays byte-identical and no existing profile
 * grows a field it never asked for.
 */
export function toProfileUtility(utility: {
  id: string
  enabled: boolean
  startWhen?: unknown
}): ProfileUtility {
  return isGameRunningUtility(utility)
    ? { id: utility.id, enabled: utility.enabled, startWhen: 'gameRunning' }
    : { id: utility.id, enabled: utility.enabled }
}

/**
 * The store's whitelist for a profile's `utilities` array: entries for a known
 * slot with a boolean `enabled`, first occurrence of an id wins. Undefined when
 * nothing valid is left, so the key is dropped rather than stored empty.
 *
 * Lives here rather than in `main/store.ts` so the sanitizer and the editor
 * build entries through the same `toProfileUtility`.
 */
export function sanitizeProfileUtilities(
  value: unknown,
  utilityKeys: Set<string>
): ProfileUtility[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }

  const utilities: ProfileUtility[] = []
  const seen = new Set<string>()

  value.forEach((entry) => {
    if (!isRecord(entry)) {
      return
    }

    const id = entry.id
    const enabled = entry.enabled

    if (
      typeof id === 'string' &&
      utilityKeys.has(id) &&
      typeof enabled === 'boolean' &&
      !seen.has(id)
    ) {
      utilities.push(toProfileUtility({ id, enabled, startWhen: entry.startWhen }))
      seen.add(id)
    }
  })

  return utilities.length > 0 ? utilities : undefined
}
