import { useEffect, useState, type ReactNode } from 'react'
import { getBundledIconErrorKey, MAX_CUSTOM_SLOTS } from '../../lib/config'
import { useAppsSettings } from './AppsContext'
import { ReadyHintNote, useReadyHints } from './readyHints'
import { ChevronDownIcon } from '../icons'
import { Tooltip } from '../Tooltip'

function getInitials(label: string) {
  const words = label.trim().split(/\s+/).filter(Boolean)

  if (words.length === 0) {
    return 'APP'
  }

  return words
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase()
}

function getCustomSlotNumber(key: string) {
  return Number(key.replace('customapp', ''))
}

// Matches useCustomSlots.handleRemoveCustomSlot's own early-return notify
// message, so the Remove button's Tooltip/aria-label give the same reason
// while blocked instead of a toast the dropped onClick (#830) never fires.
const CUSTOM_SLOT_REMOVE_BLOCKED_REASON = 'At least one custom app slot is required'

export function AppsSection({
  onBackToGames
}: {
  /** The App's way back to the game list, for the first-save note (#1122). */
  onBackToGames?: () => void
} = {}): ReactNode {
  const {
    utilities,
    appPaths,
    appNames,
    appArgs,
    appIcons,
    utilityIcons,
    iconLoadErrors,
    customSlots,
    onAppNameChange,
    onAppPathChange,
    onAppArgsChange,
    onIconLoadError,
    onBrowse,
    onAddCustomSlot,
    onRemoveCustomSlot
  } = useAppsSettings()
  // The note under the first app a save gave a path; any edit of that path
  // ends it, and undoing the edit does not bring it back (#1122). A first game
  // in the same save has its own note, which takes focus instead.
  const ready = useReadyHints()
  const readyHint = ready?.hints.apps
  const readyStale = readyHint !== undefined && (appPaths[readyHint.key] || '') !== readyHint.path
  useEffect(() => {
    if (readyStale) ready?.clear('apps')
  }, [readyStale, ready])

  const [showArgsMap, setShowArgsMap] = useState<Record<string, boolean>>({})

  // Default visibility: show the args row when the slot already has a saved
  // arg string so returning users see their configured value immediately. Once
  // the user has explicitly toggled, the explicit state in showArgsMap wins.
  const isArgsVisible = (key: string) => {
    return showArgsMap[key] !== undefined ? showArgsMap[key] : !!appArgs[key]
  }

  const toggleArgs = (key: string) => {
    setShowArgsMap((prev) => ({
      ...prev,
      [key]: prev[key] !== undefined ? !prev[key] : !appArgs[key]
    }))
  }

  return (
    <>
      {utilities.map((utility) => (
        <div
          key={utility.key}
          className="flex flex-col gap-2.5 border-b border-(--header-glass-border) px-5 py-4"
        >
          <div className="flex items-center justify-between">
            <div className="text-[10px] font-semibold uppercase tracking-widest text-(--text-secondary) opacity-80">
              {utility.isCustom ? (
                <div className="flex items-center gap-2">
                  <svg
                    aria-hidden="true"
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="shrink-0 text-(--accent)"
                  >
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
                  </svg>
                  <Tooltip label="Editable app name">
                    <input
                      type="text"
                      value={appNames[utility.key] || utility.name}
                      onChange={(e) => onAppNameChange(utility.key, e.target.value)}
                      className="min-w-0 flex-1 rounded-md border border-(--glass-border) bg-(--glass-bg) px-2 py-0.5 text-[10px] font-semibold normal-case tracking-wide text-(--text-secondary) outline-none transition-colors focus:border-(--accent) focus:text-(--text-primary)"
                      placeholder="App Name"
                      aria-label={`${utility.name} name`}
                    />
                  </Tooltip>
                </div>
              ) : (
                utility.name
              )}
            </div>

            <button
              type="button"
              onClick={() => toggleArgs(utility.key)}
              className="group flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 transition-colors hover:bg-(--glass-bg)"
              aria-label={`Toggle custom arguments for ${utility.name}`}
              aria-expanded={isArgsVisible(utility.key)}
              aria-controls={isArgsVisible(utility.key) ? `args-${utility.key}` : undefined}
            >
              <span className="text-[9px] font-bold tracking-tight text-(--text-subtle) uppercase opacity-60 transition-opacity group-hover:opacity-80">
                Custom Args
              </span>
              <ChevronDownIcon
                width={12}
                height={12}
                className={`shrink-0 text-(--text-muted) transition-transform ${isArgsVisible(utility.key) ? 'rotate-180' : ''}`}
              />
            </button>
          </div>

          <div className="flex items-center gap-4">
            {utilityIcons[utility.key] &&
            !iconLoadErrors.has(getBundledIconErrorKey(utility.key)) ? (
              // Bundled-first (#727): a built-in slot's app identity is known,
              // so its curated icon is always at least as correct as an
              // arbitrary shell-extracted exe icon — and shell extraction can
              // "succeed" with a broken image (e.g. Crew Chief's black-square
              // alpha artifact), which shell-first would keep forever. Only
              // built-ins that declare a bundled `icon` populate utilityIcons
              // (see useSettingsLoad), so custom slots and secondmonitor (no
              // asset yet) fall through to the shell-icon branch unchanged.
              // onError: if the bundled data URI fails to decode, record it
              // (namespaced key) so the render falls through to the shell
              // icon instead of showing a broken image on the PRIMARY tier.
              <img
                src={utilityIcons[utility.key]}
                alt=""
                className="h-8 w-8 object-contain drop-shadow-md shrink-0"
                onError={() => onIconLoadError(getBundledIconErrorKey(utility.key))}
              />
            ) : appIcons[utility.key] && !iconLoadErrors.has(utility.key) ? (
              <img
                src={appIcons[utility.key]}
                alt=""
                className="h-8 w-8 object-contain drop-shadow-md shrink-0"
                onError={() => onIconLoadError(utility.key)}
              />
            ) : (
              <Tooltip label={`${appNames[utility.key] || utility.name} icon fallback`}>
                <div className="fallback-initial-icon flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[10px] font-black">
                  {getInitials(appNames[utility.key] || utility.name)}
                </div>
              </Tooltip>
            )}

            <input
              type="text"
              value={appPaths[utility.key] || ''}
              onChange={(e) => onAppPathChange(utility.key, e.target.value)}
              placeholder="No executable path set"
              aria-label={`${appNames[utility.key] || utility.name} executable path`}
              className="glass-recessed min-w-0 flex-1 truncate rounded-lg px-3 py-2 font-mono text-xs text-(--text-secondary) outline-none placeholder:text-(--text-subtle) focus-visible:ring-2 focus-visible:ring-(--accent) focus:text-(--text-primary)"
            />

            {utility.isCustom && (
              <Tooltip
                label={
                  customSlots <= 1
                    ? CUSTOM_SLOT_REMOVE_BLOCKED_REASON
                    : `Remove ${appNames[utility.key] || utility.name}`
                }
              >
                <button
                  type="button"
                  // aria-disabled rather than `disabled` (#830, #1007): closing the
                  // confirm dialog hands focus back to this button via
                  // ConfirmDialog's useFocusTrap restore, and a `disabled` button
                  // refuses focus(), which is exactly what dropped focus to <body>
                  // here. `|| undefined` keeps the attribute out of the DOM when it
                  // does not apply (matching ProfileUtilitiesSection.tsx), instead of
                  // always rendering aria-disabled="true"/"false". Unlike a native
                  // `disabled` button, this one still receives hover and focus, so
                  // the Tooltip/aria-label above and below give the reason while
                  // blocked instead of repeating the action name, matching
                  // GameRowActions.tsx's blocked-reason pattern.
                  onClick={
                    customSlots <= 1
                      ? undefined
                      : () => onRemoveCustomSlot(getCustomSlotNumber(utility.key))
                  }
                  aria-disabled={customSlots <= 1 || undefined}
                  className="danger-action action-hover-scale flex h-9 w-9 cursor-pointer shrink-0 items-center justify-center rounded-xl transition-all"
                  aria-label={
                    customSlots <= 1
                      ? `Remove ${appNames[utility.key] || utility.name}. ${CUSTOM_SLOT_REMOVE_BLOCKED_REASON}`
                      : `Remove ${appNames[utility.key] || utility.name}`
                  }
                >
                  <svg
                    aria-hidden="true"
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M3 6h18" />
                    <path d="M8 6V4h8v2" />
                    <path d="M19 6l-1 14H6L5 6" />
                    <path d="M10 11v5" />
                    <path d="M14 11v5" />
                  </svg>
                </button>
              </Tooltip>
            )}
            <button
              onClick={() => onBrowse(utility.key, false)}
              aria-label={`Browse for ${appNames[utility.key] || utility.name} executable`}
              className="accent-surface-action action-hover-scale cursor-pointer shrink-0 rounded-xl px-4 py-2 text-xs font-semibold"
            >
              Browse
            </button>
          </div>

          {isArgsVisible(utility.key) && (
            <input
              id={`args-${utility.key}`}
              type="text"
              value={appArgs[utility.key] || ''}
              onChange={(e) => onAppArgsChange(utility.key, e.target.value)}
              placeholder="Optional command line arguments"
              className="glass-recessed rounded-lg px-3 py-2 font-mono text-xs text-(--text-secondary) outline-none placeholder:text-(--text-subtle) focus-visible:ring-2 focus-visible:ring-(--accent) focus:text-(--text-primary)"
              aria-label={`${appNames[utility.key] || utility.name} command line arguments`}
            />
          )}

          {readyHint?.key === utility.key && !readyStale && (
            <ReadyHintNote
              hint={readyHint}
              takesFocus={!ready?.hints.games}
              onBackToGames={onBackToGames}
            />
          )}
        </div>
      ))}
      <div className="px-5 py-3">
        <button
          type="button"
          onClick={onAddCustomSlot}
          disabled={customSlots >= MAX_CUSTOM_SLOTS}
          className="accent-surface-action action-hover-scale flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-semibold"
        >
          <svg
            aria-hidden="true"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          >
            <path d="M12 5v14" />
            <path d="M5 12h14" />
          </svg>
          Add slot
        </button>
      </div>
    </>
  )
}
