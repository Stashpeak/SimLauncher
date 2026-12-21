import { releaseProfileSwitch } from './electron'

/**
 * The row's half of main's profile switch claim (#987 criterion 3).
 *
 * Main holds a switch from its close phase until the commit, so nothing reads
 * the profile being left as the active one meanwhile (#840), and the claim's
 * token rides on `switch-profile-apps`' reply. The commit sends it with
 * `set-active-profile`, and main ends that claim whatever it answers: only that
 * one, so a commit that arrives after its claim ended cannot end a newer switch
 * of the same game (#840). Every other way out of the switch has to give it
 * back, or main holds the game until its 60 s backstop: a late refusal, a
 * cancel, a refusal before the close phase, a thrown error, and a commit that
 * failed in transit, which may never have reached main.
 *
 * One holder per row: a row runs one switch at a time (`switchInFlightRef`).
 * The row keeps each reply in it, marks the commit answered, and releases in
 * the `finally` that ends every switch, so no exit can be missed by a branch
 * added later.
 */
export interface SwitchClaimHolder {
  /** Keeps the claim a switch reply carries, and hands the reply back. */
  keep: <Reply extends { switchClaim?: string }>(reply: Reply) => Reply
  /**
   * Sends the commit with the claim held, if any. Once main answered, it has
   * ended the claim itself. Hands the answer back.
   */
  commit: <Answer>(send: (...switchClaim: [] | [string]) => Promise<Answer>) => Promise<Answer>
  /** Gives back a claim still held. Called on every exit; a no-op after a commit. */
  release: () => void
}

export function createSwitchClaimHolder(gameKey: string): SwitchClaimHolder {
  let token: string | undefined
  return {
    keep: (reply) => {
      token = reply.switchClaim
      return reply
    },
    commit: async (send) => {
      // A switch that never claimed (nothing to move) commits with no claim
      // argument at all, as it always did. Cleared only once answered: a commit
      // that fails in transit may never have reached main, and the `finally`
      // still gives the claim back.
      const answer = await send(...(token === undefined ? ([] as const) : ([token] as const)))
      token = undefined
      return answer
    },
    release: () => {
      if (token === undefined) return
      const held = token
      token = undefined
      // Not awaited: the switch is over either way, and a release that fails
      // in transit is what main's backstop is for.
      void releaseProfileSwitch(gameKey, held).catch((err: unknown) => console.error(err))
    }
  }
}
