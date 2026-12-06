/**
 * The one acceptance rule for a launch-arguments string: an app slot's Custom
 * Args (`appArgs`) and a profile's game arguments (`gameArgs`, #861) alike.
 *
 * Shared rather than a store detail for the same reason as `getExePathRejectReason`
 * in `./path.ts`: the profile editor refuses a save on this rule before it asks
 * the store to write, and the store's sanitizer enforces it on every save,
 * import and export. Two copies would be two rules.
 */

/** Longest arguments string the store keeps, measured after normalizing. */
export const MAX_LAUNCH_ARGS_LENGTH = 500

/**
 * Why an arguments string is rejected. The renderer picks its warning text
 * from this, so it names the check that failed.
 */
export type LaunchArgsRejectReason = 'too-long' | 'invalid-character'

/**
 * Characters that already act as argument separators and are turned into a
 * plain space. `parseCommandLineArgs` splits on JS `\s` outside quotes, which
 * covers all of these, so the arguments that run do not change. What changes is
 * what a person reads: the import preview (#242) shows the stored string, and a
 * U+FEFF between `+X` and `R` showed one token while two ran.
 *
 * Normalized instead of rejected, deliberately. Settings sends every slot's
 * arguments on every save, even a theme change, and a rejected `customappN`
 * entry is erased rather than restored (#915), so rejecting a tab that already
 * worked would delete someone's working arguments on an unrelated save.
 */
const SEPARATOR_CHARACTERS = /[\t\n\v\f\r\u2028\u2029\uFEFF]/g

/**
 * What is left that a person cannot see: other control characters, format
 * characters (bidi overrides such as U+202E, zero-width characters, the soft
 * hyphen) and lone surrogates. Any of them can make the preview show something
 * other than what runs, and none has a use in a command line.
 *
 * Visible spaces (U+00A0, U+3000, en and em spaces) are left alone: they are
 * legal in Windows file names, so changing them could point a quoted path
 * somewhere else.
 */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cs}]/u

/**
 * The form an arguments string is stored in: separator characters turned into
 * spaces, then trimmed. Every check below runs on this form, because it is what
 * would be stored; checking one string and storing another is how a limit gets
 * bypassed.
 */
export function normalizeLaunchArgs(value: string): string {
  return value.replace(SEPARATOR_CHARACTERS, ' ').trim()
}

/**
 * Why `value` cannot be stored as launch arguments, or null when it can. An
 * empty value is acceptable: it means "no arguments", and callers drop it.
 */
export function getLaunchArgsRejectReason(value: unknown): LaunchArgsRejectReason | null {
  if (typeof value !== 'string') {
    return 'invalid-character'
  }

  const normalized = normalizeLaunchArgs(value)

  if (INVISIBLE_CHARACTERS.test(normalized)) {
    return 'invalid-character'
  }

  return normalized.length > MAX_LAUNCH_ARGS_LENGTH ? 'too-long' : null
}

/**
 * The value to store, or undefined when there is nothing to store: rejected, or
 * empty after normalizing.
 */
export function getStorableLaunchArgs(value: unknown): string | undefined {
  if (typeof value !== 'string' || getLaunchArgsRejectReason(value) !== null) {
    return undefined
  }

  const normalized = normalizeLaunchArgs(value)
  return normalized.length > 0 ? normalized : undefined
}

/**
 * The game arguments a launch of this profile would actually pass: none when
 * the profile does not launch the game, even if a value is stored (#861). The
 * stored value is kept in that case so it comes back when the toggle does.
 */
export function getEffectiveGameArgs(profile: {
  launchAutomatically?: boolean
  gameArgs?: unknown
}): string {
  if (profile.launchAutomatically === false) {
    return ''
  }

  return getStorableLaunchArgs(profile.gameArgs) ?? ''
}
