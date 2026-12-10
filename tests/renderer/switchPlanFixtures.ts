/**
 * A profile switch plan in the shape `getProfileSwitchDiff` returns since #879,
 * for GameRow tests that mock it: apps by name, each with an id the switch is
 * confirmed by. The id here is only `id:<name>`; main's real one is slot key
 * plus path, pinned in ipcLaunch.test.ts.
 */
export function switchPlan({
  close = [],
  cancelPrompts = [],
  start = []
}: { close?: string[]; cancelPrompts?: string[]; start?: string[] } = {}) {
  const app = (name: string) => ({ id: `id:${name}`, name })
  return { close: close.map(app), cancelPrompts: cancelPrompts.map(app), start: start.map(app) }
}

/** A plan that closes one app and starts another, which the switch asks about. */
export const CLOSING_PLAN = switchPlan({ close: ['SimHub'], start: ['Crew Chief'] })
