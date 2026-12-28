/**
 * How long a toast stays up. One rule for every toast, applied by `notify`
 * itself (#1163), so no caller can show a long message for less time than it
 * takes to read. It began as the profile switch's own rule (#879, decision 4).
 */

export type ToastType = 'success' | 'warn' | 'error'

/** About 17 characters a second, a slow reading pace. */
const READING_MS_PER_CHARACTER = 60
/** A second to notice the toast before reading starts. */
const NOTICE_MS = 1000
/** So that even the longest toast still goes away. */
const MAX_TOAST_MS = 15000

/**
 * The type's usual time, 3 s for a success and 5 s for a warning or an error,
 * or longer when the text takes longer to read, capped at 15 s.
 *
 * `durationMs` replaces the usual time and is still only a floor: the reading
 * time wins over it. A caller passes a longer time for a toast that needs it,
 * or a shorter one for a short confirmation of something the user just did
 * ("Config exported", 2500), and a long text cannot be cut short by either.
 * Before #1163 an explicit time was taken as given, and a 205-character launch
 * summary was up for 5 s.
 */
export function getToastDuration(message: string, type: ToastType, durationMs?: number): number {
  const usual = durationMs ?? (type === 'success' ? 3000 : 5000)
  const reading = NOTICE_MS + message.length * READING_MS_PER_CHARACTER
  return Math.min(Math.max(usual, reading), MAX_TOAST_MS)
}
