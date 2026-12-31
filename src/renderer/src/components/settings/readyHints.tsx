import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { useAppDirty } from '../../contexts/AppDirtyContext'
import { GAMES, getUtilities } from '../../lib/config'
import { joinNames } from '../../lib/profileSwitchMessages'
import { getToastDuration } from '../../lib/toastDuration'

/**
 * The note a save leaves under the row it set up first (#1122): the first game
 * path, or the first companion app path, since nothing else on a fresh install
 * says where that entry went or how to get there.
 */
export interface ReadyHint {
  key: string
  /** The path as saved. Any edit of it ends the note. */
  path: string
  text: string
}

export interface ReadyHints {
  games?: ReadyHint
  apps?: ReadyHint
}

type PathState = { gamePaths: Record<string, string>; appPaths: Record<string, string> }

export interface FirstReady {
  hints: ReadyHints
  /** What is ready, games first, in the order the list shows them. */
  names: string[]
}

// The keys with a path, in the order Settings lists them.
function filledKeys(paths: Record<string, string>, order: string[]): string[] {
  return order.filter((key) => (paths[key] ?? '').trim().length > 0)
}

// Only a section that had no path at all before the save and has one in what
// main saved: a later save is unchanged, and a path main refused counts for
// nothing. "Before" counts every key, not the slots listed after the save:
// removing an empty custom slot shifts a configured one to a key that list
// would not have had before (break-it on PR #1144).
function newlyFilled(
  before: Record<string, string>,
  after: Record<string, string>,
  order: string[]
) {
  const hadAny = Object.values(before).some((path) => (path ?? '').trim().length > 0)
  return hadAny ? [] : filledKeys(after, order)
}

// Custom app names are the user's, so cap them as the refused-entry warning
// does.
const MAX_NAME_LENGTH = 40
const capName = (name: string) =>
  name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH)}…` : name

/** What a save set up first, from the stored paths before it and what main saved. */
export function describeFirstReady(
  before: PathState,
  after: PathState & { appNames: Record<string, string>; customSlots: number }
): FirstReady {
  const utilities = getUtilities(after.customSlots)
  const games = newlyFilled(
    before.gamePaths,
    after.gamePaths,
    GAMES.map((game) => game.key)
  )
  const apps = newlyFilled(
    before.appPaths,
    after.appPaths,
    utilities.map((utility) => utility.key)
  )
  const gameName = (key: string) => GAMES.find((game) => game.key === key)?.name ?? key
  const appName = (key: string) =>
    capName(
      after.appNames[key]?.trim() || utilities.find((utility) => utility.key === key)?.name || key
    )

  const hints: ReadyHints = {}
  if (games.length > 0) {
    hints.games = {
      key: games[0],
      path: after.gamePaths[games[0]],
      text:
        games.length === 1
          ? `${gameName(games[0])} is ready on the Games screen. Open its Profile Settings there to choose the apps that start with it.`
          : "Your games are ready on the Games screen. Open a game's Profile Settings there to choose the apps that start with it."
    }
  }
  if (apps.length > 0) {
    hints.apps = {
      key: apps[0],
      path: after.appPaths[apps[0]],
      text:
        apps.length === 1
          ? `${appName(apps[0])} is ready. Pick it in a game's Profile Settings on the Games screen.`
          : "Your apps are ready. Pick them in a game's Profile Settings on the Games screen."
    }
  }
  return { hints, names: [...games.map(gameName), ...apps.map(appName)] }
}

// The same configured paths, ignoring blank entries.
function samePaths(a: Record<string, string>, b: Record<string, string>): boolean {
  const filled = (paths: Record<string, string>) =>
    Object.entries(paths).filter(([, path]) => (path ?? '').trim().length > 0)
  const left = filled(a)
  return left.length === filled(b).length && left.every(([key, path]) => b[key] === path)
}

/** Whether a save changed a configured game or app path; true with no baseline. */
export function savedPathsChanged(before: PathState | null, after: PathState): boolean {
  return (
    !before ||
    !samePaths(before.gamePaths, after.gamePaths) ||
    !samePaths(before.appPaths, after.appPaths)
  )
}

/** The sentence the save's one toast adds, or null when nothing is new. */
export function describeReadySentence(names: string[]): string | null {
  if (names.length === 0) return null
  return `${joinNames(names)} ${names.length === 1 ? 'is' : 'are'} ready on the Games screen.`
}

/**
 * The save's one toast: "Settings saved!", or, when the save set something up
 * first, a sentence naming it, shown longer (#1122); a refused entry's warning
 * carries that sentence too. `duration` is spread into notify, so the plain
 * warning keeps Notify's default.
 */
export function describeSaveToast(
  warning: string | null,
  names: string[]
): { message: string; type: 'success' | 'warn'; duration: [] | [number] } {
  const ready = describeReadySentence(names)
  if (warning && !ready) return { message: warning, type: 'warn', duration: [] }
  if (!ready) return { message: 'Settings saved!', type: 'success', duration: [2500] }
  const type = warning ? 'warn' : 'success'
  const message = warning ? `${warning}. ${ready}` : `Settings saved. ${ready}`
  return { message, type, duration: [getToastDuration(message, type)] }
}

export interface ReadyHintsValue {
  hints: ReadyHints
  /** Ends one section's note, or every note. */
  clear: (section?: keyof ReadyHints) => void
}

export const ReadyHintsContext = createContext<ReadyHintsValue | null>(null)

/** The notes and how to end them; null outside SettingsProvider. */
export function useReadyHints(): ReadyHintsValue | null {
  return useContext(ReadyHintsContext)
}

/** SettingsProvider's state: the setter goes to the save, the value to the provider. */
export function useReadyHintsState(): { value: ReadyHintsValue; set: (hints: ReadyHints) => void } {
  const [hints, setHints] = useState<ReadyHints>({})
  const clear = useCallback((section?: keyof ReadyHints) => {
    setHints((current) => {
      if (!section) return Object.keys(current).length === 0 ? current : {}
      if (!current[section]) return current
      const next = { ...current }
      delete next[section]
      return next
    })
  }, [])
  const value = useMemo(() => ({ hints, clear }), [hints, clear])
  return { value, set: setHints }
}

/**
 * The note under a row, with the App's way back to Games. Not a live region:
 * the save's toast already says what is ready, and a second announcement in
 * the same tick would replace it (Notify.tsx keeps one polite message).
 */
export function ReadyHintNote({
  hint,
  onBackToGames
}: {
  hint: ReadyHint
  onBackToGames?: () => void
}): ReactNode {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const pendingRef = useRef(true)
  const textId = useId()
  const { isAnyDirty } = useAppDirty()

  // A Save from the sticky bar takes the bar, and the Save button that had
  // focus, away a commit or two after this note appears, and focus falls to
  // the page body (#1141). Wait for the bar to go, the way useEditorHandOff
  // does, and take focus only if it fell: after the footer's Save it stays
  // where the user put it. With two notes, the first one that is not inside
  // a collapsed section takes it, and the other finds focus no longer fallen.
  useEffect(() => {
    if (!pendingRef.current) return
    const active = document.activeElement
    const fell = !active || active === document.body
    if (!fell && isAnyDirty) return
    pendingRef.current = false
    const button = buttonRef.current
    if (!fell || !button || button.closest('[inert]')) return
    button.focus({ preventScroll: true })
    button.scrollIntoView?.({ block: 'nearest' })
  }, [isAnyDirty])

  // The text is the button's description: focus can land on it while the
  // save's toast is still being read, and a screen reader cuts that speech on
  // a focus change. The scroll margins keep it clear of the title bar above
  // and the toast below when it is scrolled into view (break-it on PR #1144).
  // A basis on the text lets the button wrap under it in a narrow window.
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pl-12">
      <p id={textId} className="settings-sublabel min-w-0 flex-1 basis-60">
        {hint.text}
      </p>
      <button
        ref={buttonRef}
        type="button"
        onClick={onBackToGames}
        aria-describedby={textId}
        className="accent-surface-action action-hover-scale shrink-0 scroll-mt-16 scroll-mb-24 cursor-pointer rounded-lg px-3 py-2 text-xs font-semibold"
      >
        Back to Games
      </button>
    </div>
  )
}
