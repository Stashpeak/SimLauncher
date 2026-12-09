import { expect, test } from 'vitest'

import { formatLaunchSettleRefusal } from '../../src/shared/launchSettle'

// #875: one wording for main's refusal and the renderer's, which mirrors main's
// window, so the two never disagree about how long is left.
test('the settle refusal rounds the time left up to whole seconds', () => {
  expect(formatLaunchSettleRefusal(10000)).toBe('Launch is settling. Try again in 10s.')
  expect(formatLaunchSettleRefusal(8001)).toBe('Launch is settling. Try again in 9s.')
  expect(formatLaunchSettleRefusal(1)).toBe('Launch is settling. Try again in 1s.')
})

// The renderer can ask in the last milliseconds before its timer fires.
test('the settle refusal never says 0s', () => {
  expect(formatLaunchSettleRefusal(0)).toBe('Launch is settling. Try again in 1s.')
  expect(formatLaunchSettleRefusal(-20)).toBe('Launch is settling. Try again in 1s.')
})
