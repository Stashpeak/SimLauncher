import { GAMES } from '../../shared/domain/registries'
import type { ElevatedFate } from './launchOutcomes'

/**
 * Wording for the launch summary toast. Pure functions, kept out of `spawn.ts`
 * so the sentences can be pinned on their own terms and the sequence stays
 * inside its code-line budget (#918). Exported for `spawn.ts` and its unit
 * tests, not part of the processes barrel surface.
 */

export interface LaunchSummaryDetails {
  /**
   * Display name of the game when it was among the already-running entries.
   * The game is named as the game and left out of the app count: a launch
   * pressed while the sim is up used to say "Started 3 apps; skipped 1 already
   * running", which reads as a fourth app nobody configured (#897).
   */
  skippedGameName?: string
  /**
   * Display name of the game when this sequence started it. The mirror of
   * `skippedGameName`: without it a launch that started the game said "Started 3
   * apps" for a game and two companions (#952). Only a start known to have
   * happened: a game still behind an unanswered consent prompt is counted in
   * `awaitingElevationCount` instead.
   */
  startedGameName?: string
  /**
   * Elevated handoffs whose consent prompt was still unanswered when the
   * sequence ended. `launchedCount` keeps counting them, as it counts every
   * handoff; the sentence gives them their own clause instead of folding them
   * into "Started N apps" (#897).
   */
  awaitingElevationCount?: number
  /**
   * Entries this sequence did not start because an EARLIER launch's prompt for
   * the very same slot is still unanswered (#873). The same clause as
   * `awaitingElevationCount`, since to the user it is the same state, but not
   * in `launchedCount`: this sequence handed nothing to that prompt.
   */
  alreadyAwaitingCount?: number
}

/** The registry name for a game key, or the key itself for one it does not know. */
export function getGameDisplayName(gameKey: string): string {
  return GAMES.find((game) => game.key === gameKey)?.name ?? gameKey
}

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * The already-running clause. With the game among the entries it is named and
 * the number that remains is the companions; without it the wording is the
 * pre-#897 one, in both of its shapes.
 */
function describeAlreadyRunning(
  skippedCount: number,
  skippedGameName: string | undefined,
  anythingStarted: boolean
): string | undefined {
  if (skippedGameName) {
    const companions = Math.max(skippedCount - 1, 0)
    return companions === 0
      ? `${skippedGameName} was already running`
      : `${skippedGameName} and ${countOf(companions, 'app')} were already running`
  }
  if (skippedCount === 0) {
    return undefined
  }
  return anythingStarted
    ? `skipped ${skippedCount} already running`
    : `${skippedCount} ${skippedCount === 1 ? 'was' : 'were'} already running`
}

/**
 * The opening clause. A game this sequence started is named the way an
 * already-running one is (#897), and the number that remains is the companions.
 * A game that started on its own is never "and 0 apps" (#952).
 */
function describeStarted(startedCount: number, startedGameName: string | undefined): string {
  if (startedGameName) {
    return startedCount === 0
      ? `Started ${startedGameName}`
      : `Started ${startedGameName} and ${countOf(startedCount, 'app')}`
  }
  return startedCount === 0 ? 'No apps were started' : `Started ${countOf(startedCount, 'app')}`
}

/**
 * Wording for a sequence that finished with no failures and no kill.
 *
 * `skippedCount` and `missingCount` are two different senses of "skipped" (see
 * LaunchResult): the first is "already running", the second is entries filtered
 * out before spawn for an invalid or missing path. The renderer concatenates the
 * skip warning naming those missing entries onto this string, so claiming "All"
 * while `missingCount > 0` produces a toast that contradicts itself in
 * consecutive sentences (#739).
 *
 * Assembled as clauses rather than nested ternaries, because the ordering IS
 * the logic and both review bots found a wrong branch in the ternary version
 * (#795).
 */
export function buildLaunchSummaryMessage(
  launchedCount: number,
  skippedCount: number,
  missingCount: number,
  details: LaunchSummaryDetails = {}
): string {
  const awaiting = details.awaitingElevationCount ?? 0
  const startedGame = details.startedGameName
  // The companions that actually started, as opposed to what this sequence
  // handed to a prompt it never saw answered, and to the game, which is named
  // rather than counted (#952).
  const startedCount = Math.max(launchedCount - awaiting - (startedGame ? 1 : 0), 0)
  const anythingStarted = startedCount > 0 || startedGame !== undefined

  // Nothing started is reachable without failing or being cancelled:
  // launchedCount subtracts elevated handoffs cancelled by a kill that did not
  // abort this sequence's controller (the `except: launchController` path used
  // by switch-profile-apps). "Started 0 apps" is never emitted.
  const clauses = [describeStarted(startedCount, startedGame)]
  const waiting = awaiting + (details.alreadyAwaitingCount ?? 0)
  if (waiting > 0) {
    clauses.push(`${waiting} ${waiting === 1 ? 'is' : 'are'} waiting for administrator permission`)
  }
  const alreadyRunning = describeAlreadyRunning(
    skippedCount,
    details.skippedGameName,
    anythingStarted
  )
  if (alreadyRunning) {
    clauses.push(alreadyRunning)
  }

  // "All" is only true when nothing was skipped in either sense, nothing is
  // still waiting on a prompt, and something started at all.
  if (clauses.length === 1 && anythingStarted && missingCount === 0) {
    return 'All profile applications launched.'
  }
  return `${clauses.join('; ')}.`
}

/**
 * An elevated handoff's fate as a stopped launch reports it. `waiting` is the
 * part of `unknown` whose answer is known after all: no canceller reached the
 * host, so its prompt is still on screen and Yes starts the app (#1168).
 */
export type StoppedLaunchElevatedFate = ElevatedFate | 'waiting'

function countSentence(count: number, one: string, many = one): string {
  if (count === 0) return ''
  return count === 1 ? ` One app ${one}.` : ` ${count} apps ${many}.`
}

/**
 * Wording for a launch that a Close Apps or a profile departure stopped
 * midway (#670). Nothing that was stopped is named as closed: an elevated app
 * that got past its prompt survives the kill (#670 Codex P2), one still behind
 * its prompt starts when it is answered, and only a handoff whose host is gone
 * without a report is hedged. A cancelled or refused handoff started nothing and
 * is not mentioned (Codex P2 on #779).
 *
 * The hedge used to cover the still-waiting case too, and the 1.3.1 smoke read
 * "may have started" while the prompt sat unanswered on screen (#1168).
 */
export function buildStoppedLaunchMessage(fates: readonly StoppedLaunchElevatedFate[]): string {
  const count = (fate: StoppedLaunchElevatedFate) => fates.filter((f) => f === fate).length
  return [
    'Launch cancelled: closed apps instead.',
    countSentence(
      count('survived'),
      'started with administrator permission and cannot be closed from here'
    ),
    countSentence(
      count('waiting'),
      'is still waiting for administrator permission and will start if you answer Yes to the Windows prompt',
      'are still waiting for administrator permission and will start if you answer Yes to the Windows prompts'
    ),
    countSentence(
      count('unknown'),
      'may have started with administrator permission and could not be closed from here'
    )
  ].join('')
}

/**
 * Wording when every valid entry was already running and nothing was spawned.
 * Saying "All" while `missingCount > 0` contradicts the skip warning the
 * renderer concatenates onto this string (#739). With the game among the
 * running entries it is named instead (#897), which claims nothing about "all".
 *
 * An entry left out because its earlier prompt is still unanswered (#873) is
 * not running, so neither sentence below is true of it; the summary wording
 * names it as waiting instead.
 */
export function buildNothingToLaunchMessage(
  skippedCount: number,
  missingCount: number,
  skippedGameName?: string,
  alreadyAwaitingCount = 0
): string {
  if (alreadyAwaitingCount > 0) {
    return buildLaunchSummaryMessage(0, skippedCount, missingCount, {
      skippedGameName,
      alreadyAwaitingCount
    })
  }
  if (skippedGameName) {
    const companions = Math.max(skippedCount - 1, 0)
    return companions === 0
      ? `${skippedGameName} is already running.`
      : `${skippedGameName} and ${countOf(companions, 'app')} are already running.`
  }
  return missingCount > 0
    ? 'The remaining profile applications are already running.'
    : 'All profile applications are already running.'
}
