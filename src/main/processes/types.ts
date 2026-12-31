import type { ChildProcess } from 'child_process'

/**
 * `access_denied` — taskkill/WMI confirmed the process is still alive but Windows
 * refused the kill (elevated target, see #390).  `still_running` — kill call
 * succeeded according to the API but a post-kill tasklist recheck shows the exe
 * is still present.  `unknown` — any other condition where we cannot confirm the
 * process exited.
 */
export type KillFailureReason = 'access_denied' | 'still_running' | 'unknown'

export interface KillFailure {
  appName: string
  appPath: string
  reason: KillFailureReason
}

/**
 * The outcome of one kill attempt against one process name.
 *
 * Lives here rather than in `kill.ts` because it is the contract BETWEEN the two
 * halves of the kill path: `win32KillUtils.ts` produces these, `kill.ts`
 * interprets them. Declaring it in either half would make the other import from
 * its own consumer (#773).
 */
export interface KillAttemptResult {
  processName: string
  success: boolean
  appPath?: string
  gameKey?: string
  error?: string
  accessDenied?: boolean
  notFound?: boolean
  staleTask?: boolean
  stillRunning?: boolean
  /**
   * Set only when this attempt positively observed a process under
   * `processName`: PIDs discovered at its path, a tracked child that was really
   * there, or an `/IM` taskkill that found something to act on.
   *
   * Deliberately NOT the inverse of `notFound`. A WMI lookup that errors out
   * returns neither, and treating that absence as evidence would let a failed
   * lookup vouch for a sibling it never looked at (CodeRabbit on #818).
   */
  targetConfirmed?: boolean
}

/**
 * `invalid` — the configured path failed the .exe path-shape check
 * (isValidExePath). `missing` — the path is a well-formed .exe path but the
 * file no longer exists on disk (moved after a game update, or uninstalled).
 */
export type SkippedLaunchReason = 'invalid' | 'missing'

/**
 * A profile entry that was filtered out of a launch before any process was
 * spawned. `key` is the game/utility key (see ProfileLaunchEntry) so the
 * renderer can resolve it to the display name the user actually configured,
 * rather than showing the raw path (#639).
 */
export interface SkippedLaunchEntry {
  key: string
  path: string
  reason: SkippedLaunchReason
}

/**
 * One entry a launch tried to start. `started` is a start known to have happened,
 * an elevated one included once Windows reported it; `awaiting` is an elevated
 * handoff whose consent prompt was still unanswered when the sequence ended, so
 * nothing may be said to have started (#779). A handoff the sequence cancelled
 * itself started nothing and has no outcome.
 */
export interface LaunchEntryOutcome {
  key: string
  path: string
  status: 'started' | 'awaiting' | 'failed'
  /** Why a failed start failed, as the sentence a Launch shows; absent for a denied prompt. */
  error?: string
}

export interface LaunchResult {
  success: boolean
  message?: string
  warning?: string
  error?: string
  /**
   * Launches this sequence started or handed off. Counts an elevated handoff
   * whose consent prompt went unanswered inside the grace window; `message`
   * gives that handoff its own clause instead of counting it as started (#897).
   * The renderer's launch lock no longer reads it: it follows
   * `settleRemainingMs`, which main arms on any attempted start (#875).
   */
  launchedCount?: number
  /**
   * Entries not (re)launched because they were ALREADY RUNNING, the game among
   * them when the profile launches it; `message` names the game rather than
   * counting it (#897). Unrelated to `skipped`.
   */
  skippedCount?: number
  elevatedCount?: number
  failedCount?: number
  killFailures?: KillFailure[]
  /**
   * Consent prompts left on screen because this operation killed a pending
   * elevated handoff (#809). A count, not a sentence: the renderer composes the
   * copy, like it does for killFailures and skipped.
   */
  strandedConsentPrompts?: number
  /** Entries excluded before spawn for an invalid/missing exe path (#639). NOT counted by `skippedCount`. */
  skipped?: SkippedLaunchEntry[]
  /**
   * What became of each entry the sequence tried to start, in launch order, so
   * a caller can name them (#879). Set when the loop ran to its end, whether it
   * succeeded or not.
   */
  outcomes?: LaunchEntryOutcome[]
  /**
   * True when a kill (Close Apps) aborted this sequence mid-flight (#670).
   * `success` is false in this case, but it is not a failure either — the
   * renderer should show a neutral "cancelled" toast, not an error toast.
   */
  cancelled?: boolean
  /**
   * How long main's post-launch settle window still runs, in ms, when the reply
   * was built; absent when none runs. Set by the launch IPC handlers, not by
   * `launchProfileApps`, and mirrored by the renderer's launch lock (#875).
   */
  settleRemainingMs?: number
  /**
   * Launch armed the game watcher: the profile's apps that wait for the game
   * start once its own process appears (#987). Set by `launch-profile` only.
   */
  waiting?: boolean
}

export interface KillResult {
  success: boolean
  message?: string
  error?: string
  closedCount: number
  failedCount: number
  failures: KillFailure[]
  /**
   * The paths this kill closed. Not an attempt that found nothing at its path,
   * nor one that found its app already gone, which `closedCount` still counts;
   * a second same-named exe at another path gets no attempt at all, since the
   * image-name pass kills one path per name. The profile switch names as closed
   * only these (#879).
   */
  closedPaths?: string[]
  /**
   * Consent prompts left on screen because this operation killed a pending
   * elevated handoff (#809). A count, not a sentence: the renderer composes the
   * copy, like it does for killFailures and skipped.
   */
  strandedConsentPrompts?: number
}

/**
 * Options threaded into `launchProfileApps` by a caller that has already
 * registered its own cancellation token before the sequence starts. The two
 * IPC flows with async work ahead of the launch call (`relaunch-missing-profile`,
 * `switch-profile-apps` — see `ipc/launch.ts`) register early so a Close Apps
 * click during that pre-launch window has something to abort (#716). When
 * omitted, `launchProfileApps` registers its own controller, unchanged from
 * #670.
 */
export interface LaunchProfileAppsOptions {
  controller?: AbortController
  /**
   * Which profile these entries came from, when it is NOT the persisted active
   * one. Only `switch-profile-apps` needs it: the renderer launches the incoming
   * profile's apps and saves the new `activeProfileId` afterwards, so anything
   * reading the store mid-switch sees the OUTGOING profile. Today that decides
   * whether the launched apps are tracked at all (#591), which is the difference
   * between a fire-and-forget profile and a managed one.
   */
  profileId?: string
}

/**
 * Options threaded into `killProfileApps` so a caller that has already
 * registered its OWN in-flight launch controller for the same `gameKey` (the
 * `switch-profile-apps` handler, mid-switch) can kill the outgoing profile's
 * apps without self-aborting that registration (#716) — see
 * `abortActiveLaunches`'s `except` parameter.
 */
export interface KillProfileAppsOptions {
  except?: AbortController
  /**
   * The apps that wait for the game are closed because it ended (#987), not
   * because the user switched profiles. Unlike a switch this asks politely first
   * when that is on, and leaves alone what another game holds (#878).
   */
  automatic?: boolean
}

/**
 * Why a launch attempt failed, classified once (`classifyLaunchFailure` in
 * `launchFailures.ts`) instead of left as a raw OS error for every exit to
 * forward. `#877`: the raw text is a Node spawn error (`spawn UNKNOWN`) or,
 * for an elevated handoff, PowerShell's base64 `-EncodedCommand` echoed back
 * with CLIXML stderr, neither is something a user can act on, and the
 * latter can carry the app's own launch arguments.
 *
 * `elevation_failed` covers every elevated-handoff failure, not just a
 * generic one: `error.code` is `1` for any failure on that path (declined
 * prompt or genuine Windows error alike, #953), so there is nothing in it to
 * classify further yet. Keeping it as its own reason (rather than folding it
 * into `unknown`) is what makes a future split, once #953 lands a real
 * signal, a change to the classifier and formatter only, not to every call
 * site that currently sets it.
 */
export type LaunchFailureReason =
  'missing' | 'not_a_program' | 'access_denied' | 'elevation_failed' | 'unknown'

/**
 * The true outcome of an elevated (UAC) handoff that settled AFTER the bounded
 * grace window already resolved its promise as `elevated` (#675). The caller has
 * been told `elevated` and cannot be told again, so this is the only channel by
 * which the real result reaches it (#779).
 */
export type LateElevatedOutcome = {
  appPath: string
} & (
  | { outcome: 'elevated' }
  | { outcome: 'cancelled' }
  | { outcome: 'failed'; error: string; reason: LaunchFailureReason }
)

export type AppLaunchResult =
  | { status: 'launched'; appPath: string }
  /**
   * `confirmed: false` means the grace window expired with the UAC prompt still
   * unanswered, so this is an optimistic report, not an observed launch. Never
   * tell the user an unconfirmed app "started" (#779).
   *
   * `handoffId` identifies THIS handoff, not this exe: two profile slots may
   * point at the same path (per-slot args, #357), so appPath is not unique
   * within a sequence. It is the key a late outcome is filed and read under.
   */
  | {
      status: 'elevated'
      appPath: string
      warning: string
      confirmed: boolean
      handoffId: number
    }
  // `error` is the already-formatted, user-facing sentence (`error: string`
  // is the IPC contract every caller already forwards, #877 design). `reason`
  // is required alongside it so a producer cannot forget to classify the
  // failure, but the type itself does not stop `error` from holding raw
  // text: every producer currently builds it with
  // `buildLaunchFailureSentence(reason)`, and that discipline, not the type
  // checker, is what keeps a raw `getErrorMessage(err)` out of `error`.
  | { status: 'failed'; appPath: string; error: string; reason: LaunchFailureReason }
  // The launch was aborted (Close Apps) during the async pre-spawn work, so
  // the process was deliberately never spawned (#670).
  | { status: 'cancelled'; appPath: string }

export interface ProfileLaunchEntry {
  /**
   * Utility key (e.g. `simhub`, `customapp1`, `customapp20`) or the game key when
   * the entry represents the game executable itself. Used to look up per-slot
   * launch arguments so two custom-app slots that share the same exe still get
   * their own args (#357).
   */
  key: string
  path: string
  /**
   * The game's own arguments, as stored on the profile being launched (#861).
   * Set only on the game entry, and taken by KEY when the entry is built, never
   * matched by path: #357 lets a utility slot point at the game's exe, and that
   * slot keeps its own `appArgs`. Utility arguments stay in `appArgs`, looked up
   * by `key` at spawn time.
   */
  args?: string
}

export type ProfileLaunchInput = string | ProfileLaunchEntry

export interface RunningProcessEntry {
  process: ChildProcess
  path: string
  name: string
  gameKey: string
  isGame: boolean
}

export interface ProcessNameMismatchWarningEntry {
  path: string
  name: string
  gameKey: string
  /**
   * Whether the exe that exited was launched as the game, copied from its
   * `runningProcesses` record (#874). Read instead of comparing `path` with the
   * game path configured now, which can change while the warning stands.
   */
  isGame: boolean
  warning: string
  /**
   * Optional wall-clock expiry (ms since epoch). When set, the entry is
   * eligible for pruning by `pruneExpiredProcessNameMismatchWarnings` once
   * the current time passes this value. Entries without an expiry persist
   * until the user explicitly dismisses the icon.
   */
  expiresAt?: number
  /**
   * The configured secondary executable the running poll saw take over from
   * this game's stub (#978), as written in the profile. While it runs the
   * warning is untrue and hidden; its exit is the game closing and deletes the
   * entry; removing it from the profile clears this and the warning returns.
   */
  handedOffTo?: string
  /**
   * Image names running just before the game exe was spawned, from a read that
   * succeeded; absent when it failed. A secondary already in it is not
   * evidence of the handoff, and with no baseline nothing is.
   */
  namesRunningAtLaunch?: ReadonlySet<string>
}

export interface UnclosedProcessEntry {
  path: string
  name: string
  gameKey: string
  error: string
  reason: KillFailureReason
  /**
   * Explicit flag set when the kill was `access_denied`. Kept separately from
   * `reason` so the renderer can show a lock icon without re-interpreting the
   * free-form `error` string.
   */
  elevated?: boolean
}
