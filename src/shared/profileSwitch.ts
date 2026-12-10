/**
 * What a profile switch says when what the user confirmed is no longer what it
 * would do (#879, decision 6). Said once: the switch does not ask again. Main
 * says it when more would close than was confirmed; the row says it when the
 * row stopped running while the question was open. Shared so the two cannot
 * drift.
 */
export const PROFILE_SWITCH_CHANGED_MESSAGE = 'Something changed. Pick the profile again.'
