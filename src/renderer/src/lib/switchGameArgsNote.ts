import { getEffectiveGameArgs } from '../../../shared/launchArgs'

/**
 * The sentence a profile switch adds to its toast when the game keeps running
 * with arguments the incoming profile would not give it (#861), or null.
 *
 * Gated on the GAME running (`isGameRunning`), not the row's aggregate
 * `isRunning`: a companion alone running is no reason to talk about the game.
 *
 * Compares what each profile would actually pass (`getEffectiveGameArgs`), so a
 * profile with "Launch game with profile" off counts as passing nothing, even
 * though it keeps a stored value.
 *
 * Worded so that it stays true when the premise is shaky. `isGameRunning` is
 * also true for an untracked mismatch entry, and main does not record which
 * arguments the running game was started with, so switching A to B and back to
 * A shows the note again although the game already runs with A's. "Apply the
 * next time it launches" is true in every one of those cases; "the game keeps
 * running with the old ones" would not be.
 */
export function getSwitchGameArgsNote(
  isGameRunning: boolean,
  currentProfile: { launchAutomatically?: boolean; gameArgs?: unknown },
  nextProfile: { launchAutomatically?: boolean; gameArgs?: unknown },
  game: { name: string }
): string | null {
  if (
    !isGameRunning ||
    getEffectiveGameArgs(currentProfile) === getEffectiveGameArgs(nextProfile)
  ) {
    return null
  }

  // Worded for the toast that names the switch's apps around it (#879): "Its"
  // read as the last app named.
  return `New game arguments apply the next time ${game.name} launches.`
}
