import path from 'path'

import type { LaunchOrigin } from '../../shared/launchState'
import { getExeName, normalizePathForComparison } from '../utils'

import { setLaunchingGame } from './launchState'
import type {
  KillProfileAppsOptions,
  ProcessNameMismatchWarningEntry,
  RunningProcessEntry,
  UnclosedProcessEntry
} from './types'

export const runningProcesses = new Map<string, RunningProcessEntry>()
export const unclosedProcesses = new Map<string, UnclosedProcessEntry>()

/**
 * Normalized companion path -> the game key whose launch claimed it, for
 * companions that were ALREADY RUNNING when that launch reached them (#853).
 *
 * `runningProcesses` cannot hold these: it is keyed on a live `ChildProcess`
 * handle, and a process we did not spawn has none. But the profile did ask for
 * the app, it is up, and `killLaunchedApps` closes it by path, so the launch
 * establishes ownership just as much as a spawn does. Without that, one already
 * running companion put a Close Apps control on every OTHER row whose profile
 * merely configures the same app.
 *
 * Attribution only, never a kill handle. In memory only, so a restart drops it
 * and every configuring profile claims the app again, which is the state #851
 * replaces with a persisted memory.
 *
 * Keyed by the normalized path so one app is claimed once, but it keeps the RAW
 * path too, because that is the only form the running-apps tick can answer
 * about: its path states are keyed by the path as configured, and an unresolved
 * path reads as RUNNING by design. A normalized key handed to that resolver
 * therefore never matches and the claim would outlive the process forever.
 *
 * `seenRunning` is what makes the claim survive its own launch. A claim is made
 * when the launch decides the app is this profile's, which is BEFORE the app is
 * up: companions start one at a time with delays between them, and an elevated
 * one waits on a consent prompt that can sit on screen for two minutes. The
 * scan ticks throughout. Pruning a claim for something not running yet deleted
 * every claim within a tick or two of being made, which is why the mechanism
 * measured as completely inert on a real machine. So a claim is pending until
 * the poll has seen its app once, and only then does its exit end it.
 *
 * `startConfirmed` is the one other fact that settles a pending claim: Windows
 * reported the elevated start as done, so the app exists whether or not the
 * poll has looked yet (see `confirmClaimedStart`).
 */
export const adoptedCompanionOwners = new Map<
  string,
  { path: string; gameKey: string; seenRunning: boolean; startConfirmed?: boolean }
>()

/**
 * An elevated host for `appPath` reported its start as done (#873). A pending
 * claim then no longer rests on a prediction, so nothing settling later for the
 * same path may withdraw it as one that turned out wrong. Two slots on one exe
 * raise two prompts (#357), and a Yes to one followed by a No to the other used
 * to delete the claim on the app the Yes had just started, whenever the No
 * landed before the poll's next tick.
 */
export function confirmClaimedStart(appPath: string, gameKey: string | undefined): void {
  const claim = adoptedCompanionOwners.get(normalizePathForComparison(appPath))
  if (claim && claim.gameKey === gameKey) {
    claim.startConfirmed = true
  }
}
export const processNameMismatchWarnings = new Map<string, ProcessNameMismatchWarningEntry>()
export const suppressedProcessNameMismatchWarnings = new Set<string>()

// One AbortController per gameKey with an in-flight launchProfileApps sequence.
// Lives here (not spawn.ts) so kill.ts can abort a sequence without a circular
// import between the two process-lifecycle modules (#670).
const activeLaunchControllers = new Map<string, AbortController>()

/**
 * Reports the registry's game to main's launch state (#987). Called after each
 * of the registry's two writers, which are the narrowest points that see every
 * launch start and end: the relaunch and switch handlers register here before
 * their scans, and every sequence unregisters in a `finally`. An abort does not
 * write the registry, so it is not a change; the aborted sequence's `finally`
 * is.
 *
 * The first key is the whole answer because the registry never holds two:
 * every registration is preceded, with no await between, by a refusal while
 * any other controller is registered (#716).
 */
function syncLaunchingGame(origin?: LaunchOrigin): void {
  setLaunchingGame(activeLaunchControllers.keys().next().value ?? null, origin)
}

/**
 * Games seen running in a succeeded tasklist read, mapped to the monotonic
 * timestamp of the FIRST read in the current streak (#204), and the process
 * names this session has watched.
 *
 * A timestamp rather than a bare marker because auto-close only treats a
 * disappearance as the end of a session once the game has been running for
 * long enough to have been one. That is what keeps a launcher stub, which
 * flickers through a scan or two and hands off to a differently-named child,
 * from reading as an exit (Codex on #826).
 *
 * Auto-close's state, kept HERE rather than in autoClose.ts so that
 * `registerActiveLaunch` below can clear it synchronously. Clearing it from a
 * scan instead is not sound: `publishRunningApps('launch')` is fire-and-forget
 * (spawn.ts), observers only run after that publish's tasklist await, and a
 * companion-only or failed sequence can finish and unregister before the read
 * resolves. The scan would then see no active launch, consume the PREVIOUS
 * session's marker and close the companions the launch had just started
 * (Codex on #826).
 *
 * The names travel with the evidence because evidence gathered for one watched
 * set must never arm a close for another (#874, decision 8). A session keeps
 * every name it has watched: the game path repointed, or a secondary removed,
 * while the game runs does not make the game look gone, because the process
 * still runs under the name the session started with.
 */
export interface GameSessionEvidence {
  since: number
  exeNames: ReadonlySet<string>
}

export const gamesSeenRunning = new Map<string, GameSessionEvidence>()

/**
 * The same evidence for the game's own process alone (#987): `acs.exe` without
 * the Content Manager in front of it. Its end closes the apps that wait for the
 * game, while `gamesSeenRunning` goes on for the launcher's session. Cleared by
 * the same rule, in `registerActiveLaunch`.
 */
export const gameProcessSeenRunning = new Map<string, GameSessionEvidence>()

/**
 * Monotonic count of launches registered per game (#204).
 *
 * "Is a launch active right now" is a point-in-time sample, and a
 * companion-only or failed sequence can register AND unregister inside a single
 * tasklist read, so an auto-close that samples it before and after its read can
 * miss the launch entirely and then close what that launch just started
 * (CodeRabbit on #826). A counter cannot be missed: a pending close records the
 * value it was armed against and refuses to act if it has moved.
 */
const launchGenerations = new Map<string, number>()

export function getLaunchGeneration(gameKey: string): number {
  return launchGenerations.get(gameKey) ?? 0
}

/**
 * Registers `gameKey`'s launch sequence: the controller Close Apps aborts, a new
 * launch generation, and main's launching game.
 *
 * `'watcher'` is the game watcher's short launch of the apps that wait for the
 * game (#987). It starts companions for the session that is running, so it
 * keeps that session's exit evidence (criterion 6): dropping it would let the
 * game's next exit go unseen, and the companions it started would never close.
 * It still takes a new generation, so a close armed before it stands down.
 */
export function registerActiveLaunch(gameKey: string, origin?: LaunchOrigin): AbortController {
  const controller = new AbortController()
  activeLaunchControllers.set(gameKey, controller)
  launchGenerations.set(gameKey, getLaunchGeneration(gameKey) + 1)
  // A new launch supersedes the previous session, so its exit evidence must go
  // at the moment the launch is registered, not whenever a scan next lands.
  if (origin !== 'watcher') {
    gamesSeenRunning.delete(gameKey)
    gameProcessSeenRunning.delete(gameKey)
  }
  // The registry holds one controller at a time (#716), so the origin of the
  // one registered now is the origin until its unregister empties it.
  syncLaunchingGame(origin)
  return controller
}

/**
 * Elevated (UAC) handoffs whose consent prompt is still unanswered, from the
 * moment the PowerShell host exists until it exits (#675, #873).
 *
 * This registry is the ONLY handle anything has on a pending host, and
 * `cancelPendingElevatedHandoffs` the only thing that kills one. It used to be
 * filled only when the grace window expired, which left the first ten seconds
 * of every prompt reachable solely through the sequence's abort signal, and the
 * abort killed every pending host of the sequence with no regard for slot,
 * tracking or game. Whoever aborted first therefore decided the scope, which is
 * why the same Close Apps or switch cancelled too much on one run and too
 * little on the next (#873). An abort now only stops the sequence.
 *
 * Without a registry at all, a Close Apps after the sequence ended found no
 * controller and no running target, so approving the still-visible prompt
 * would start the app AFTER the user asked to close everything (Codex P1 on
 * #779). Lives here, next to activeLaunchControllers, so kill.ts can reach it
 * without importing spawn.ts.
 */
export interface PendingElevatedHandoff {
  gameKey?: string
  /**
   * The profile SLOT this handoff belongs to, and the ONLY stable way to decide
   * whether it is leaving.
   *
   * Two slots can point at one exe with different `appArgs` (#357), so the path
   * alone does not identify it and a caller matching on path cancels both
   * (CodeRabbit on #782). The path is not a usable tie-breaker either: it is a
   * launch-time snapshot, while a caller's entries are rebuilt from the CURRENT
   * `appPaths`, so editing that slot's exe in Settings while a prompt is
   * unanswered makes the two disagree and a `key + path` match miss the handoff
   * entirely (Codex P2 on #842). The key does not move.
   *
   * The game's own handoff carries the game key here, which no utility slot
   * can, so a profile departure matching on leaving slot keys can never reach
   * it (#782).
   */
  appKey?: string
  /** The path as launched. Only the duplicate-launch check reads it. */
  appPath: string
  /**
   * Kill the host. Returns whether it was actually killed, which is what
   * strands a consent prompt (#809): false when the host had already exited
   * and its callback simply has not run yet.
   */
  cancel: () => boolean
}

// `registeredAt` is wall-clock and read only by the debug snapshot (#867), as
// the handoff's age. Stored beside the entry rather than on it, so a caller's
// `matches` predicate still receives exactly the object it registered.
const pendingElevatedHandoffs = new Map<
  number,
  { entry: PendingElevatedHandoff; registeredAt: number }
>()

/** A prompt appeared, or at least one is over: answered, timed out or cancelled. */
type PendingHandoffChange = 'registered' | 'ended'
const handoffChangeListeners = new Set<(change: PendingHandoffChange) => void>()

function reportHandoffChange(change: PendingHandoffChange): void {
  handoffChangeListeners.forEach((listener) => listener(change))
}

/**
 * Follows the registry, for the tray's Close Apps item (#883); returns the stop.
 * A listener must not throw: it runs inside the elevated launch that registers
 * and inside the cancel, and either would fail with it.
 */
export function onPendingElevatedHandoffChange(
  listener: (change: PendingHandoffChange) => void
): () => void {
  handoffChangeListeners.add(listener)
  return () => {
    handoffChangeListeners.delete(listener)
  }
}

export function registerPendingElevatedHandoff(
  handoffId: number,
  entry: PendingElevatedHandoff
): void {
  pendingElevatedHandoffs.set(handoffId, { entry, registeredAt: Date.now() })
  reportHandoffChange('registered')
}

export function unregisterPendingElevatedHandoff(handoffId: number): void {
  // False when a cancel already removed it, which reported the end then.
  if (pendingElevatedHandoffs.delete(handoffId)) {
    reportHandoffChange('ended')
  }
}

/** Whether any handoff still waiting on its prompt satisfies `matches`. */
export function hasPendingElevatedHandoff(
  matches: (entry: PendingElevatedHandoff) => boolean
): boolean {
  return Array.from(pendingElevatedHandoffs.values()).some(({ entry }) => matches(entry))
}

/**
 * Whether this handoff's host is still alive behind its consent prompt.
 *
 * An entry leaves the registry only when its host exits or a canceller kills
 * it, so one still here was reached by no cancel at all: the prompt is on
 * screen, and answering Yes starts the app (#1168). Gone without a recorded
 * outcome is the opposite: the host exited and its callback has not reported
 * yet, so nobody knows whether the app started.
 */
export function isElevatedHandoffPending(handoffId: number): boolean {
  return pendingElevatedHandoffs.has(handoffId)
}

/**
 * Whether any handoff still waiting on a consent prompt targets this path.
 *
 * Two profile slots may point at one exe (#357), so one slot's denial says
 * nothing about the other's prompt. Ownership of a companion is per PATH, so
 * acting on the first slot to settle would throw away a claim the still-pending
 * slot is about to need (#853).
 */
export function hasPendingElevatedHandoffForPath(appPath: string): boolean {
  const wanted = normalizePathForComparison(appPath)
  return Array.from(pendingElevatedHandoffs.values()).some(
    ({ entry }) => normalizePathForComparison(entry.appPath) === wanted
  )
}

/**
 * Whether this exact launch, the same game, slot and path, is still behind an
 * unanswered prompt. Starting it again raises a second consent prompt for an
 * app the first one is about to start (#873).
 *
 * All three, deliberately. Another slot on the same exe carries its own args
 * (#357), and a slot whose exe was edited since its prompt appeared is a
 * different launch, so either still starts. And the same game only: whether
 * this game's app starts must not hang on a prompt that another game's Close
 * Apps or profile switch may cancel at any moment.
 */
export function isLaunchAwaitingElevation(
  gameKey: string,
  appKey: string,
  appPath: string
): boolean {
  const wanted = normalizePathForComparison(appPath)
  return Array.from(pendingElevatedHandoffs.values()).some(
    ({ entry }) =>
      entry.gameKey === gameKey &&
      entry.appKey === appKey &&
      normalizePathForComparison(entry.appPath) === wanted
  )
}

/**
 * The pending handoffs of `gameKey` whose slot is one of `slotKeys`: exactly
 * what `cancelDepartingHandoffs` cancels for the same keys, so the profile
 * switch plan can count them before it does (#876). By slot, like the cancel,
 * so a slot whose path was edited or cleared while its prompt waits is still
 * counted.
 */
export function getPendingHandoffsForSlots(
  gameKey: string,
  slotKeys: readonly string[]
): { appKey: string; appPath: string }[] {
  const wanted = new Set(slotKeys)
  return Array.from(pendingElevatedHandoffs.values()).flatMap(({ entry }) =>
    entry.gameKey === gameKey && entry.appKey !== undefined && wanted.has(entry.appKey)
      ? [{ appKey: entry.appKey, appPath: entry.appPath }]
      : []
  )
}

/**
 * Cancel every still-pending elevated handoff for `gameKey`, or all of them when
 * `gameKey` is undefined (the global "close everything" kill). Each entry
 * removes itself as its callback settles, so this is safe to call on every kill.
 *
 * Returns how many hosts THIS call killed, which is how many consent prompts it
 * left on screen doing nothing (#809). Returned rather than accumulated in a
 * module-level counter for a later drain: the caller that chose the hosts is
 * the one that has to explain the prompts, and a shared count could only ever
 * be attributed to whoever drained it next.
 *
 * `matches` narrows it further. Without it the scope is the whole game, which is
 * right for "close everything I started here" but wrong for anything that stops
 * a SUBSET: a profile switch that happens to stop one app would otherwise also
 * kill the host of an app both profiles enable and that the switch never
 * intended to touch, costing the user a permission prompt they were about to
 * approve (#782).
 *
 * A predicate rather than a path list, for two reasons that pull the same way.
 *
 * Identity here is the SLOT, never the path. Two slots can share one exe (#357),
 * so a path list cancels the retained slot's prompt along with the leaving one
 * (CodeRabbit on #782), and the path recorded on an entry is a launch-time
 * snapshot that the caller's current `appPaths` may no longer agree with (Codex
 * on #842). Both narrowing callers, `killProfileApps` and the profile switch,
 * therefore match on `appKey`.
 *
 * And a predicate does not have to narrow by identity at all: `killLaunchedApps`
 * uses one to keep the whole-game scope while excluding handoffs whose profile
 * currently has tracking off (#591).
 */
export function cancelPendingElevatedHandoffs(
  gameKey?: string,
  matches?: (entry: PendingElevatedHandoff) => boolean
): number {
  let killed = 0
  const pendingBefore = pendingElevatedHandoffs.size
  pendingElevatedHandoffs.forEach(({ entry }, handoffId) => {
    if (gameKey !== undefined && entry.gameKey !== gameKey) {
      return
    }
    if (matches && !matches(entry)) {
      return
    }
    pendingElevatedHandoffs.delete(handoffId)
    // `cancel` is a callback owned by spawn.ts and it runs synchronously inside
    // this loop, so a throw would abandon every entry after it AND propagate
    // into whichever caller is running. That matters now that one of them is
    // `save-profile` (#782): the same shape took down four config tests when the
    // untracked reconcile went synchronous on #834. Deleted before the call, so
    // a throwing entry cannot be retried forever either.
    try {
      if (entry.cancel()) {
        killed += 1
      }
    } catch (err) {
      console.error('Failed to cancel a pending elevated handoff:', err)
    }
  })
  if (pendingElevatedHandoffs.size < pendingBefore) {
    reportHandoffChange('ended')
  }
  return killed
}

/**
 * Clear the registry entry once launchProfileApps' sequence ends. Only clears
 * it if `controller` is still the registered one — a new launch for the same
 * gameKey may have already installed its own fresh controller (started right
 * after this one was cancelled), and that must not be torn down early.
 */
export function unregisterActiveLaunch(gameKey: string, controller: AbortController): void {
  if (activeLaunchControllers.get(gameKey) === controller) {
    activeLaunchControllers.delete(gameKey)
    syncLaunchingGame()
  }
}

/**
 * Whether the registry holds any controller other than `except`. This is the
 * second half of the launch gate (#716 review finding): spawn.ts's
 * `activeLaunches` Set only fills once launchProfileApps starts, but the
 * relaunch/switch IPC handlers register their controller BEFORE their
 * pre-launch async work (tasklist scans, the switch's kill phase). During
 * that window `activeLaunches` is still empty, so any gate reading only it
 * would let a competing launch through — whose registration would then evict
 * the first handler's controller from this registry, leaving its sequence
 * unreachable by Close Apps. `except` lets launchProfileApps' own gate skip
 * the caller's own threaded-through controller, so a handler's launch is not
 * blocked by its own registration.
 */
/**
 * Whether a launch sequence for this game is in flight right now (#204).
 *
 * Auto-close needs this because "the game exe is absent" is also true for the
 * whole run-up of a launch: with `gamePosition: 'last'` the game starts after
 * its utilities, and `launchDelayMs` allows up to 30s between entries, so the
 * exe can legitimately be missing for far longer than the grace window while a
 * new session is starting.
 */
export function isLaunchActiveForGame(gameKey: string): boolean {
  return activeLaunchControllers.has(gameKey)
}

// Counted, because a per-game Close Apps and the tray's global one can overlap
// on the same game, and the first to finish must not release the other's hold.
const closingGameKeys = new Map<string, number>()

/**
 * Hold these games as launched for the running poll while a Close Apps works
 * on them (#976). Returns the release, to be called once every leftover is
 * registered as unclosed.
 *
 * Without the hold, the row flashed as stopped mid-close. Each companion the
 * close kills publishes an `exit` snapshot, and once the last launched one is
 * gone nothing keeps the game counted as launched, so a companion SimLauncher
 * cannot close (an elevated one, surfaced only as a tracked app of a launched
 * game) dropped out of the strip. It came back one tasklist read later, when
 * `finalizeKillAttempts` registered it as unclosed. With Focus active title on,
 * that was two jumps.
 */
export function holdGamesDuringClose(gameKeys: Iterable<string>): () => void {
  const held = Array.from(new Set(gameKeys))
  held.forEach((gameKey) => closingGameKeys.set(gameKey, (closingGameKeys.get(gameKey) ?? 0) + 1))

  let released = false
  // Idempotent: the kill releases early on success and again from a `finally`.
  return () => {
    if (released) {
      return
    }
    released = true
    held.forEach((gameKey) => {
      const count = (closingGameKeys.get(gameKey) ?? 0) - 1
      if (count > 0) {
        closingGameKeys.set(gameKey, count)
      } else {
        closingGameKeys.delete(gameKey)
      }
    })
  }
}

export function getGamesHeldDuringClose(): string[] {
  return Array.from(closingGameKeys.keys())
}

export function hasOtherActiveLaunchControllers(except?: AbortController): boolean {
  for (const controller of activeLaunchControllers.values()) {
    if (controller !== except) {
      return true
    }
  }
  return false
}

/**
 * Abort the in-flight launch sequence for `gameKey`, or every in-flight
 * sequence when `gameKey` is undefined (the tray/global "close everything"
 * kill has no single gameKey to target). Called from kill.ts before it does
 * any kill work, so a launch loop already mid-sequence cannot spawn the next
 * queued app during or after the kill (#670).
 *
 * It stops the SEQUENCE and nothing else. A handoff the sequence is parked on
 * stops being waited for, but its PowerShell host is left alone: which hosts
 * die is decided only by `cancelPendingElevatedHandoffs`, with the caller's own
 * rule. When the abort killed hosts too, one controller per game meant every
 * prompt of the sequence died, untracked, retained slot and game alike (#873).
 *
 * `options.except` skips one specific controller regardless of which gameKey
 * it is registered under. This is for a caller that registered its OWN
 * controller before doing kill work as part of a launch sequence it is
 * itself orchestrating (`switch-profile-apps`, #716) — without it, that
 * kill's own `abortActiveLaunches(gameKey)` call would self-abort the very
 * sequence it belongs to. A real Close Apps click never passes `except`, so
 * it still aborts everything as before.
 *
 * `AbortController.abort()` is itself idempotent (a second call is a no-op),
 * so this is safe to call on every kill request even when nothing is
 * currently launching for the target gameKey.
 */
export function abortActiveLaunches(gameKey?: string, options?: KillProfileAppsOptions): void {
  activeLaunchControllers.forEach((controller, key) => {
    if (controller === options?.except) {
      return
    }
    if (gameKey === undefined || key === gameKey) {
      controller.abort()
    }
  })
}

/**
 * Leaving a profile: stop the game's launch and kill the hosts of the slots
 * the incoming profile does not enable (#782, #873). Returns how many hosts it
 * killed, for the caller to report as stranded prompts (#809).
 *
 * Shared by every departure (the switch, `save-profile`, `set-active-profile`,
 * `save-profiles`), so they cannot drift apart again: #841 was `save-profiles`
 * simply not doing what `save-profile` did.
 *
 * The launch it stops is rarely a live one any more (#843). `save-profile` and
 * `set-active-profile` refuse a departure while this game's sequence runs, the
 * switch passes its own controller as `except`, and `save-profiles` keeps the
 * stored active profile while it can. What remains is a Settings copy that no
 * longer has the stored active profile at all. The hosts it kills are mostly
 * prompts that outlived their sequence past the grace window.
 *
 * Regardless of tracking. Fire-and-forget protects a RUNNING app from being
 * closed; it does not keep a departed profile's prompt alive (Codex P2 on
 * #842). And never the game's own handoff: it is keyed by the game key, which
 * no leaving utility slot can carry.
 *
 * `options.except` is for the switch: its own controller is registered under
 * this game, and aborting it would cancel the switch itself.
 */
export function cancelDepartingHandoffs(
  gameKey: string,
  leavingSlotKeys: readonly string[],
  options?: KillProfileAppsOptions
): number {
  if (leavingSlotKeys.length === 0) {
    return 0
  }
  abortActiveLaunches(gameKey, options)
  const leaving = new Set(leavingSlotKeys)
  return cancelPendingElevatedHandoffs(
    gameKey,
    (handoff) => handoff.appKey !== undefined && leaving.has(handoff.appKey)
  )
}

/**
 * Signal that the upcoming exit of `appPath` is intentional (user-initiated
 * kill). The suppression is consumed exactly once by
 * `consumeProcessNameMismatchWarningSuppression` so the fast-exit mismatch
 * warning is not shown when SimLauncher itself caused the close.
 */
export function suppressProcessNameMismatchWarning(appPath: string): void {
  suppressedProcessNameMismatchWarnings.add(normalizePathForComparison(appPath))
}

export function consumeProcessNameMismatchWarningSuppression(appPath: string): boolean {
  const key = normalizePathForComparison(appPath)
  const suppressed = suppressedProcessNameMismatchWarnings.has(key)
  // One-shot: delete regardless of whether it was set so a suppression
  // registered for a kill cannot accidentally absorb a subsequent
  // unrelated fast-exit of the same exe.
  suppressedProcessNameMismatchWarnings.delete(key)
  return suppressed
}

/**
 * Reconcile `runningProcesses` against the live tasklist snapshot.
 *
 * Deliberately NOT matched on the Map key (a normalised path), because some
 * apps replace their process with a child of the same exe name: the original
 * PID is gone but the image is still there, and a key comparison would drop a
 * record that is still live. The question is "is anything running at this
 * path", which is what the predicate answers.
 *
 * Takes a PREDICATE rather than the name set it used to take (#674). Asking by
 * name alone meant a same-named process anywhere on the system kept a dead
 * record alive forever, and the caller is the only party that can answer the
 * path question, so it passes in the answer rather than the raw snapshot. Same
 * reasoning as `pruneUntrackedGames` taking keys: this module stays free of
 * both profile and process-resolution knowledge.
 *
 * The predicate must answer "yes" when it does not know. A record is user
 * visible, so an unobserved tick must not delete it.
 */
export function pruneStoppedRunningProcesses(isPathRunning: (appPath: string) => boolean): void {
  runningProcesses.forEach((appProcess, key) => {
    if (!isPathRunning(appProcess.path)) {
      runningProcesses.delete(key)
    }
  })
}

/**
 * Drop every surfaced record belonging to a game whose active profile has
 * process tracking off (#591), without touching the processes themselves.
 *
 * Takes the keys rather than reading the store so this module stays free of
 * profile knowledge, matching `pruneStoppedRunningProcesses` above.
 */
export function pruneUntrackedGames(untrackedGameKeys: Set<string>): void {
  if (untrackedGameKeys.size === 0) {
    return
  }

  runningProcesses.forEach((entry, key) => {
    if (untrackedGameKeys.has(entry.gameKey)) {
      runningProcesses.delete(key)
    }
  })
  unclosedProcesses.forEach((entry, key) => {
    if (untrackedGameKeys.has(entry.gameKey)) {
      unclosedProcesses.delete(key)
    }
  })
  processNameMismatchWarnings.forEach((entry, key) => {
    if (untrackedGameKeys.has(entry.gameKey)) {
      processNameMismatchWarnings.delete(key)
    }
  })
  // `pendingElevatedHandoffs` is deliberately NOT touched here, and it used to
  // be (Codex on #834). A handoff belonging to a now-untracked game has to be
  // hidden from Close Apps, and this pass was how that happened: the entry was
  // deleted outright.
  //
  // Both attempts to express it as stored state were wrong. Deleting put the
  // handoff out of reach of the profile-switch and config-import consumers #782
  // added, which need it precisely because the user is leaving that profile.
  // Marking `tracked = false` instead fixed that and introduced a one-way door:
  // this pass only ever receives the UNTRACKED set, so turning tracking back on
  // while the prompt is still pending never restored the flag and Close Apps
  // ignored the handoff forever (Codex P2 on #842).
  //
  // So tracking is not stored on the handoff at all. `killLaunchedApps` reads it
  // live from the active profile at cancellation time, which is always current
  // by construction and has no direction to get wrong.
}

export function pruneExpiredProcessNameMismatchWarnings(now = Date.now()): void {
  processNameMismatchWarnings.forEach((entry, key) => {
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
      processNameMismatchWarnings.delete(key)
    }
  })
}

export function getUnclosedProcessKey(
  gameKey: string | undefined,
  appPath: string,
  processName: string
): string {
  // Callers occasionally pass a bare process name (e.g. "foo.exe") as the
  // appPath fallback. Bare names lack drive/separator info, so resolving them
  // via normalizePathForComparison would pin the key to the launcher's cwd —
  // not what we want. Detect the bare-name case and lowercase it directly;
  // otherwise canonicalise the full path the same way every other Maps/Sets
  // site does.
  const fallback = appPath || processName
  const isBareName = path.win32.basename(fallback) === fallback
  const pathPart = isBareName ? fallback.toLowerCase() : normalizePathForComparison(fallback)
  return `${gameKey || 'unknown'}:${pathPart}`
}

/**
 * `appPath` may be running as administrator for `gameKey`, so SimLauncher may
 * not be able to close it: a close of it already failed because Windows denied
 * it (the lock icon in the row's strip), or this session started it through a
 * consent prompt that Windows reported done. The profile switch asks this
 * before it promises to close the app (#879, decision 3).
 */
export function mayRunElevated(gameKey: string, appPath: string): boolean {
  const entry = unclosedProcesses.get(getUnclosedProcessKey(gameKey, appPath, getExeName(appPath)))
  if (entry !== undefined && (entry.elevated ?? entry.reason === 'access_denied')) return true
  const claim = adoptedCompanionOwners.get(normalizePathForComparison(appPath))
  return claim?.gameKey === gameKey && claim.startConfirmed === true
}

export function dismissAppIcon(appPath: string, gameKey?: string): void {
  const normalizedPath = normalizePathForComparison(appPath)
  processNameMismatchWarnings.delete(normalizedPath)
  unclosedProcesses.delete(getUnclosedProcessKey(gameKey, appPath, getExeName(appPath)))
}

/**
 * Everything this module holds, as plain data, for the debug snapshot (#867).
 * Read-only: it copies out of the registries and never prunes, aborts or
 * consumes, so taking a snapshot cannot change the state it reports. The
 * cancel callbacks and process handles stay behind; only what a guard reads
 * goes out.
 */
export function describeProcessState(now = Date.now()) {
  const handoffs = Array.from(pendingElevatedHandoffs, ([handoffId, { entry, registeredAt }]) => ({
    handoffId,
    gameKey: entry.gameKey,
    appKey: entry.appKey,
    appPath: entry.appPath,
    ageMs: now - registeredAt
  }))

  return {
    activeLaunches: Array.from(activeLaunchControllers, ([gameKey, controller]) => ({
      gameKey,
      aborted: controller.signal.aborted,
      generation: getLaunchGeneration(gameKey),
      // The handoffs registered for this game. A whole-game Close Apps cancels
      // them only while the game's active profile tracks processes
      // (`killLaunchedApps`, #591), which the snapshot's effective profile
      // shows; this module has no profile knowledge to apply that itself.
      sameGameHandoffIds: handoffs
        .filter((handoff) => handoff.gameKey === gameKey)
        .map((handoff) => handoff.handoffId)
    })),
    launchGenerations: Object.fromEntries(launchGenerations),
    pendingElevatedHandoffs: handoffs,
    gamesHeldDuringClose: Object.fromEntries(closingGameKeys),
    // performance.now() values, so only meaningful against each other and
    // against the auto-close section, which reports on the same clock.
    gamesSeenRunningSince: Object.fromEntries(
      Array.from(gamesSeenRunning, ([gameKey, evidence]) => [gameKey, evidence.since])
    ),
    gameProcessSeenRunningSince: Object.fromEntries(
      Array.from(gameProcessSeenRunning, ([gameKey, evidence]) => [gameKey, evidence.since])
    ),
    runningProcesses: Array.from(runningProcesses, ([key, entry]) => ({
      key,
      pid: entry.process.pid,
      path: entry.path,
      name: entry.name,
      gameKey: entry.gameKey,
      isGame: entry.isGame
    })),
    unclosedProcesses: Array.from(unclosedProcesses, ([key, entry]) => ({ key, ...entry })),
    adoptedCompanionOwners: Array.from(adoptedCompanionOwners, ([key, claim]) => ({
      key,
      ...claim
    })),
    processNameMismatchWarnings: Array.from(processNameMismatchWarnings, ([key, entry]) => ({
      key,
      path: entry.path,
      gameKey: entry.gameKey,
      isGame: entry.isGame,
      handedOffTo: entry.handedOffTo,
      expiresAt: entry.expiresAt,
      namesRunningAtLaunch: entry.namesRunningAtLaunch && Array.from(entry.namesRunningAtLaunch)
    })),
    suppressedProcessNameMismatchWarnings: Array.from(suppressedProcessNameMismatchWarnings)
  }
}
