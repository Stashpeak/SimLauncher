import type { WatcherState } from '../../shared/launchState'
import { getActiveStoredProfile, getStoredProfiles, isProcessTrackingEnabled } from '../profiles'

import { getMainLaunchState, onLaunchStateChanged } from './launchState'
import { hasPendingElevatedHandoff, onPendingElevatedHandoffChange } from './state'
import { invalidateProcessNameCache } from './tasklist'

/**
 * Whether the tray's Close Apps, the one for every game, would do anything right
 * now (#883). The tray dims its item when it would not, so nobody clicks it for
 * nothing or takes it for a sign that something is running.
 *
 * The two mistakes are not equal. Enabled with nothing to do costs a dialog that
 * says so (`closeApps.ts`). Dimmed while a launch, a consent prompt or a
 * companion is still there takes away the one way to stop it from the tray. So
 * every doubt here reads as available: no read yet, a failed one, one that began
 * before the last change, or a poll that is not running.
 *
 * It adds no poll, timer or process read (decision of 2026-10-10). Launches,
 * watchers and consent prompts are main's own registries, which report their
 * changes. Companions come from the running-apps read, through the set it already
 * works out for the rows' own Close Apps (`getClosableLaunchedAppGameKeys`),
 * which is kept in sync with what `killLaunchedApps` closes.
 */

/** Whether a companion runs that Close Apps would close, or why nobody can say. */
type CompanionAnswer = 'closable' | 'none' | 'unknown'

// What the newest finished read said, null when it could not look. `order` is
// when it began, so a slower, older read cannot overrule it.
let lastRead: { order: number; changesSeen: number; closable: boolean | null } | null = null
let readsBegun = 0
// Moves whenever the answer in hand may have stopped being true. A read counts
// only when it began after the last move.
let companionChanges = 0
let pollRunning = false
let onChange: (() => void) | null = null

function getCompanionAnswer(): CompanionAnswer {
  if (!pollRunning || lastRead?.changesSeen !== companionChanges || lastRead.closable === null) {
    return 'unknown'
  }
  return lastRead.closable ? 'closable' : 'none'
}

/**
 * Something that can change what Close Apps would close happened: a start, an
 * exit, a close, a saved profile. The answer in hand is from before it, so it
 * stands for nothing until a read that begins now or later has finished.
 */
export function noteCompanionsChanged(): void {
  companionChanges += 1
  onChange?.()
}

/** Whether the running-apps poll is there to correct an answer that goes stale. */
export function setCompanionPollRunning(running: boolean): void {
  pollRunning = running
  onChange?.()
}

/**
 * Runs one running-apps read and keeps its answer. `read` reports whether a
 * companion is closable once it knows; one that throws, or ends without a
 * report because the process list could not be read, leaves the answer unknown.
 */
export async function trackCompanionRead<T>(
  read: (report: (closable: boolean) => void) => Promise<T>
): Promise<T> {
  readsBegun += 1
  const order = readsBegun
  const changesSeen = companionChanges
  let closable: boolean | null = null
  try {
    return await read((reported) => {
      closable = reported
    })
  } finally {
    if (order > (lastRead?.order ?? 0)) {
      lastRead = { order, changesSeen, closable }
      onChange?.()
    }
  }
}

/**
 * Whether the game a pending elevated handoff belongs to is currently managed
 * (#591). Answered from the store on every call, never cached on the handoff:
 * the prompt can outlive any number of tracking toggles in both directions.
 *
 * A handoff with no `gameKey` counts as tracked. It cannot be attributed to a
 * profile that opted out, and the safe default for Close Apps is to close.
 *
 * Here rather than in `kill.ts`, which cancels by it, so the item and the close
 * cannot disagree about a prompt (#883).
 */
export function isHandoffProfileTracked(handoffGameKey?: string): boolean {
  if (handoffGameKey === undefined) {
    return true
  }
  return isProcessTrackingEnabled(getActiveStoredProfile(getStoredProfiles()[handoffGameKey]))
}

/**
 * Whether Close Apps does anything to this watcher (`onCloseApps` in
 * `gameWatcher.ts`): it disarms a wait that Launch armed, keeps a queued race
 * from starting its apps whoever armed the watcher, and aborts a start in
 * progress. A watcher for games started outside SimLauncher waits all the time
 * and Close Apps leaves it waiting, so counting it would keep the item enabled
 * for good. During a race only its companions matter, and those are read.
 */
function isWatcherStoppable({ origin, phase }: WatcherState): boolean {
  return phase === 'queued' || phase === 'starting' || (phase === 'waiting' && origin === 'launch')
}

/**
 * What decides the answer, for the debug snapshot as well.
 *
 * A held profile switch is not in it. While the switch runs, its sequence is the
 * launch in flight. Once it has replied, only the row's save is left, and Close
 * Apps neither ends the claim nor stops that save.
 */
function getInputs() {
  const { launchingGameKey, watchers } = getMainLaunchState()
  return {
    companions: getCompanionAnswer(),
    launchInFlight: launchingGameKey !== null,
    watchers: Object.keys(watchers).filter((gameKey) => isWatcherStoppable(watchers[gameKey])),
    trackedPromptPending: hasPendingElevatedHandoff((handoff) =>
      isHandoffProfileTracked(handoff.gameKey)
    )
  }
}

/** Whether Close Apps for every game would do something, or might. Never throws. */
export function isCloseAppsAvailable(): boolean {
  try {
    const inputs = getInputs()
    return (
      inputs.companions !== 'none' ||
      inputs.launchInFlight ||
      inputs.watchers.length > 0 ||
      inputs.trackedPromptPending
    )
  } catch (err) {
    // An unreadable store is one more doubt. And this runs inside the
    // registries' own writes, where a throw would take a launch down with it.
    console.error('Failed to work out whether Close Apps has anything to do:', err)
    return true
  }
}

/** The answer and what it is made of, for the debug snapshot (#867). Read-only. */
export function describeCloseAppsAvailability() {
  return { available: isCloseAppsAvailable(), ...getInputs() }
}

/**
 * Calls `listener` whenever the answer may have changed, so the tray can ask for
 * it again. Returns the stop.
 *
 * The end of a launch and the end of a consent prompt are also changes to the
 * companions: either may have just started one, and nothing publishes the running
 * apps for a prompt answered Yes, nor for a switch until it is saved. A watcher
 * that ends has started nothing, so it is not.
 */
export function initCloseAppsAvailability(listener: () => void): () => void {
  onChange = listener
  let launchWasInFlight = getMainLaunchState().launchingGameKey !== null

  const stopLaunchState = onLaunchStateChanged(() => {
    const launchInFlight = getMainLaunchState().launchingGameKey !== null
    const launchEnded = launchWasInFlight && !launchInFlight
    launchWasInFlight = launchInFlight
    if (launchEnded) noteCompanionsChanged()
    else listener()
  })
  const stopHandoffs = onPendingElevatedHandoffChange((change) => {
    if (change === 'registered') {
      listener()
      return
    }
    // As a spawn does (`spawn.ts`): a list cached a moment before the app
    // started would answer the next read without it.
    invalidateProcessNameCache()
    noteCompanionsChanged()
  })

  return () => {
    stopLaunchState()
    stopHandoffs()
    onChange = null
  }
}
