import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { useAppDirty } from '../../contexts/AppDirtyContext'
import { GAMES, getUtilities } from '../../lib/config'
import { joinNames } from '../../lib/profileSwitchMessages'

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

// Only a section that had no path before the save and has one in what main
// saved: a later save is unchanged, and a path main refused counts for nothing.
function newlyFilled(
  before: Record<string, string>,
  after: Record<string, string>,
  order: string[]
) {
  return filledKeys(before, order).length > 0 ? [] : filledKeys(after, order)
}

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
    after.appNames[key]?.trim() || utilities.find((utility) => utility.key === key)?.name || key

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

/** The sentence the save's one toast adds, or null when nothing is new. */
export function describeReadySentence(names: string[]): string | null {
  if (names.length === 0) return null
  return `${joinNames(names)} ${names.length === 1 ? 'is' : 'are'} ready on the Games screen.`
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
  takesFocus,
  onBackToGames
}: {
  hint: ReadyHint
  /** The first note of the save; the only one that may take focus. */
  takesFocus: boolean
  onBackToGames?: () => void
}): ReactNode {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const pendingRef = useRef(takesFocus)
  const { isAnyDirty } = useAppDirty()

  // A Save from the sticky bar takes the bar, and the Save button that had
  // focus, away a commit or two after this note appears, and focus falls to
  // the page body (#1141). Wait for the bar to go, the way useEditorHandOff
  // does, and take focus only if it fell: after the footer's Save it stays
  // where the user put it.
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

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pl-12">
      <p className="settings-sublabel min-w-0 flex-1">{hint.text}</p>
      <button
        ref={buttonRef}
        type="button"
        onClick={onBackToGames}
        className="accent-surface-action action-hover-scale shrink-0 cursor-pointer rounded-lg px-3 py-2 text-xs font-semibold"
      >
        Back to Games
      </button>
    </div>
  )
}
