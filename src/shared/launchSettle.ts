/**
 * The refusal a launch gets while main's post-launch settle window runs (#342),
 * worded once for both processes. Main refuses with it, and the renderer, whose
 * launch lock mirrors main's window since #875, says the same thing rather than
 * a vaguer sentence that disagreed with the toast main sent a moment later.
 *
 * Never fewer than one second: the renderer can ask in the last few
 * milliseconds before its timer fires, and "Try again in 0s" is not a reason.
 */
export function formatLaunchSettleRefusal(remainingMs: number): string {
  return `Launch is settling. Try again in ${Math.max(1, Math.ceil(remainingMs / 1000))}s.`
}
