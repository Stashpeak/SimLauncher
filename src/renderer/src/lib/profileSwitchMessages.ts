import { formatStrandedConsentPrompts } from '../../../shared/strandedConsentPrompts'
import type { getProfileSwitchDiff, switchProfileApps } from './electron'
import { formatKillFailures } from './killFailures'
import { formatSkippedLaunchEntries } from './skippedLaunchEntries'

/**
 * The words a profile switch uses, in its confirmation and in its toast (#879).
 * Pure functions, kept out of `GameRow` so the sentences can be pinned on their
 * own terms and the row stays inside its code-line budget (#918).
 */

export type ProfileSwitchPreview = Awaited<ReturnType<typeof getProfileSwitchDiff>>
export type ProfileSwitchReply = Awaited<ReturnType<typeof switchProfileApps>>
type ToastType = 'success' | 'warn' | 'error'

/**
 * "A", "A and B", "A, B and C". Every name, never "and N more": until #852 a
 * companion that another running game also uses is protected only by being
 * named in the confirmation (#879, decision 3).
 */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

const isOrAre = (names: readonly string[]) => (names.length === 1 ? 'is' : 'are')

/**
 * Whether main's switch changed anything: closed an app, started one (a start
 * still waiting on its prompt counts, as it does in `launchedCount`), or
 * cancelled a leaving app's prompt (`strandedConsentPrompts`). A switch main
 * ran can move nothing, when the app it was to close exited on its own and
 * the destination starts nothing, and the row then treats it like an empty
 * diff (#1166, CodeRabbit on #1171).
 */
export function movedApps(result: ProfileSwitchReply | undefined): boolean {
  if (!result) return false
  return (
    (result.closed?.length ?? 0) > 0 ||
    (result.launchedCount ?? 0) > 0 ||
    (result.strandedConsentPrompts ?? 0) > 0
  )
}

/**
 * The confirmation's body, asked only when the switch closes something (#879,
 * decision 3): every app it closes and every app it starts, by name. A leaving
 * app still waiting for administrator permission gets its own sentence, since
 * the switch cancels its prompt rather than closing anything. An app whose close
 * already failed for lack of permission keeps the hedge the failure toast uses
 * (`killFailures.ts`), because the switch may not be able to close it either.
 * The game is named last when it runs, since a switch never touches it.
 */
export function describeSwitchConfirmation(
  plan: ProfileSwitchPreview,
  gameName: string,
  isGameRunning: boolean
): string {
  const closing = plan.close.map((app) => app.name)
  const starting = plan.start.map((app) => app.name)
  const waiting = plan.cancelPrompts.map((app) => app.name)
  const elevated = plan.close.filter((app) => app.elevated).map((app) => app.name)
  const sentences: string[] = []
  if (closing.length > 0) {
    const andStarts = starting.length > 0 ? ` and starts ${joinNames(starting)}` : ''
    sentences.push(`This closes ${joinNames(closing)}${andStarts}.`)
  } else if (starting.length > 0) {
    sentences.push(`This starts ${joinNames(starting)}.`)
  }
  if (waiting.length > 0) {
    sentences.push(
      `${joinNames(waiting)} ${isOrAre(waiting)} waiting for administrator permission and will not start.`
    )
  }
  if (elevated.length > 0) {
    sentences.push(
      `If ${joinNames(elevated)} ${isOrAre(elevated)} running as administrator, close ${elevated.length === 1 ? 'it' : 'them'} manually or run SimLauncher as administrator.`
    )
  }
  if (isGameRunning) {
    sentences.push(`${gameName} keeps running.`)
  }
  return sentences.join(' ')
}

/**
 * How long a toast stays up: the type's usual time, or longer when the text
 * takes longer to read (#879, decision 4). About 17 characters a second, a slow
 * reading pace, plus a second to notice it, capped so a toast still goes away.
 */
export function getToastDuration(message: string, type: ToastType): number {
  const usual = type === 'success' ? 3000 : 5000
  return Math.min(Math.max(usual, 1000 + message.length * 60), 15000)
}

export interface SwitchOutcomeInput {
  /** The profile switched to, as committed. */
  destinationName: string
  /** Main's reply, when the switch went through `switch-profile-apps`. */
  result?: ProfileSwitchReply
  game: { key: string; name: string }
  gameArgsNote: string | null
  /** Prompts left on screen by the switch and by its commit, together. */
  strandedConsentPrompts: number
}

/**
 * The one toast a committed switch shows (#879, decision 4): where it switched
 * to, what it closed and started, by name, then what went wrong, then the game
 * arguments note. One toast, so a screen reader hears one announcement.
 *
 * A failed start is an error, reported the way a Launch reports one, with the
 * switch saved all the same (decision 5). Anything else that went wrong is a
 * warning. "Switched to X" alone stays as it always was, without a full stop.
 */
export function describeSwitchOutcome({
  destinationName,
  result,
  game,
  gameArgsNote,
  strandedConsentPrompts
}: SwitchOutcomeInput): { message: string; type: ToastType; durationMs: number } {
  const done = [`Switched to ${destinationName}`]
  if (result?.closed?.length) done.push(`Closed ${joinNames(result.closed)}`)
  if (result?.started?.length) done.push(`Started ${joinNames(result.started)}`)

  const failures: string[] = []
  const failedToStart = result?.failedToStart ?? []
  if (failedToStart.length === 1 && failedToStart[0].error) {
    failures.push(`${failedToStart[0].name} failed to start: ${failedToStart[0].error}`)
  } else if (failedToStart.length > 0) {
    failures.push(`${joinNames(failedToStart.map((app) => app.name))} failed to start`)
  } else if (result && !result.success && result.error) {
    failures.push(result.error)
  }

  const warnings: string[] = []
  if (result?.killFailures?.length) warnings.push(formatKillFailures(result.killFailures))
  if (result?.skipped?.length) {
    warnings.push(
      formatSkippedLaunchEntries(result.skipped, { gameKey: game.key, gameName: game.name })
    )
  }
  if (result?.warning) warnings.push(result.warning)
  const strandedNote = formatStrandedConsentPrompts(strandedConsentPrompts)
  if (strandedNote) warnings.push(strandedNote)

  const sentences = [...done, ...failures, ...warnings, ...(gameArgsNote ? [gameArgsNote] : [])]
  const message =
    sentences.length === 1
      ? sentences[0]
      : sentences.map((text) => text.replace(/\.?$/, '.')).join(' ')
  const type: ToastType = failures.length > 0 ? 'error' : warnings.length > 0 ? 'warn' : 'success'
  return { message, type, durationMs: getToastDuration(message, type) }
}
