import type {
  AppLaunchResult,
  LateElevatedOutcome,
  LaunchEntryOutcome,
  ProfileLaunchEntry
} from './types'

type ElevatedResult = Extract<AppLaunchResult, { status: 'elevated' }>

/**
 * What an elevated handoff turned out to be, as `launchProfileApps` resolves it:
 * the app runs, the prompt is still unanswered, Windows refused it, or the
 * sequence killed the host itself.
 */
export type ElevatedFate = 'survived' | 'unknown' | 'failed' | 'cancelled'

/**
 * Each entry's outcome, for a caller that names the apps instead of counting
 * them (#879). `results[i]` belongs to `entries[i]`: the loop pushes one result
 * for every entry it reaches and stops at the first it does not, so an entry
 * past the end has no outcome.
 *
 * An elevated start counts as started only once Windows reported it (#779), and
 * a handoff the sequence cancelled started nothing, so it has no outcome at all.
 * Kept out of `spawn.ts` for its code-line budget (#918).
 */
export function describeLaunchOutcomes(
  entries: readonly ProfileLaunchEntry[],
  results: readonly AppLaunchResult[],
  fateOf: (result: ElevatedResult) => ElevatedFate,
  // A prompt refused after the grace window: its outcome came in late and
  // carries the sentence a Launch shows (CodeRabbit on #1137).
  lateOutcomeOf: (handoffId: number) => LateElevatedOutcome | undefined = () => undefined
): LaunchEntryOutcome[] {
  return results.flatMap((result, index): LaunchEntryOutcome[] => {
    const { key, path } = entries[index]
    if (result.status === 'cancelled') return []
    if (result.status === 'launched') return [{ key, path, status: 'started' }]
    if (result.status === 'failed') return [{ key, path, status: 'failed', error: result.error }]
    const fate = fateOf(result)
    if (fate === 'cancelled') return []
    if (fate === 'failed') {
      const late = lateOutcomeOf(result.handoffId)
      return [
        {
          key,
          path,
          status: 'failed',
          ...(late?.outcome === 'failed' ? { error: late.error } : {})
        }
      ]
    }
    return [{ key, path, status: fate === 'survived' ? 'started' : 'awaiting' }]
  })
}
