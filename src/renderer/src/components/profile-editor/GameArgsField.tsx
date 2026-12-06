import { useId, type ReactNode } from 'react'

interface GameArgsFieldProps {
  value: string
  // Off when the profile does not launch the game, so the arguments would
  // never be passed. The value stays on screen, and stored, for when the
  // toggle comes back.
  enabled: boolean
  onChange: (value: string) => void
}

/**
 * The game's own launch arguments for this profile (#861).
 *
 * Full width under the behaviour toggles rather than a cell of their grid: an
 * arguments line needs the room. Never collapsed behind a toggle the way an
 * app's Custom Args are in Settings: a new profile clones the active one,
 * arguments included, and a VR flag carried into a fresh profile has to be
 * visible to be noticed.
 *
 * `disabled`, not only dimmed, when the game is not launched: a dimmed input
 * that still takes typing would accept edits that do nothing.
 */
export function GameArgsField({ value, enabled, onChange }: GameArgsFieldProps): ReactNode {
  const inputId = useId()
  const hintId = useId()

  return (
    <div
      className={`mt-2.5 flex flex-col gap-2 rounded-xl bg-(--glass-bg) p-3 transition-opacity ${
        enabled ? '' : 'opacity-50'
      }`}
    >
      <label htmlFor={inputId} className="text-sm font-medium text-(--text-secondary)">
        Game launch arguments
      </label>
      <input
        id={inputId}
        type="text"
        value={value}
        disabled={!enabled}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Optional command line arguments"
        aria-describedby={hintId}
        spellCheck={false}
        className="glass-recessed rounded-lg px-3 py-2 font-mono text-xs text-(--text-secondary) outline-none placeholder:text-(--text-subtle) focus-visible:ring-2 focus-visible:ring-(--accent) focus:text-(--text-primary) disabled:cursor-not-allowed"
      />
      {/* Also covers saving the active profile while the game runs, which the
          switch toast cannot: a running game keeps the arguments it started
          with. */}
      <span id={hintId} className="text-xs text-(--text-muted)">
        {enabled
          ? 'Applies the next time the game launches.'
          : 'Used only when "Launch game with profile" is on.'}
      </span>
    </div>
  )
}
