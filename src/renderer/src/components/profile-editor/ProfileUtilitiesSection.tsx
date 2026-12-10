import { useCallback, type DragEvent, type ReactNode } from 'react'
import { getBundledIconErrorKey, type ProfileUtility, type Utility } from '../../lib/config'
import { Toggle } from '../Toggle'

interface ProfileUtilitiesSectionProps {
  appPaths: Record<string, string>
  appNames: Record<string, string>
  appIconCache: Record<string, string>
  // Bundled curated icons for built-ins that ship one, keyed by utility key.
  // Preferred over the shell-extracted appIconCache entry (bundled-first,
  // #727) — same precedence as AppsSection and the GameList running strip.
  utilityIcons: Record<string, string>
  failedIcons: Record<string, boolean>
  fetchingIcons: boolean
  dragUtilityId: string | null
  dropTarget: { id: string; placement: 'before' | 'after' } | null
  utilityByKey: Map<string, Utility>
  availableUtilities: Utility[]
  enabledUtilityEntries: ProfileUtility[]
  disabledUtilityEntries: ProfileUtility[]
  onToggleUtility: (key: string) => void
  onMoveEnabledUtility: (draggedId: string, targetId: string, placement: 'before' | 'after') => void
  onStartUtilityDrag: (event: DragEvent<HTMLDivElement>, utilityKey: string) => void
  onDropTargetChange: (dropTarget: { id: string; placement: 'before' | 'after' } | null) => void
  onDragUtilityIdChange: (utilityId: string | null) => void
  onIconFailed: (utilityKey: string) => void
  // Opens Settings at Utility Apps. The list is empty until an app there has a
  // path, so on a fresh install this is the next step, and the empty state
  // used to leave the user to find it alone (#1093).
  onOpenAppsSettings?: () => void
}

export function ProfileUtilitiesSection(props: ProfileUtilitiesSectionProps): ReactNode {
  const { availableUtilities, enabledUtilityEntries, disabledUtilityEntries, onToggleUtility } =
    props

  // Toggling moves a row between the two grids below (one column enabled,
  // two columns + a border disabled), so React treats it as unmounting the
  // row in its old parent and mounting a new one in the other, rather than
  // moving the same node: the focused switch is destroyed with the old row
  // (#1005). `utility-toggle-${key}` is a stable id across that remount (set
  // on the Toggle below), so once the real toggle has run and React has
  // committed the move, re-focus the switch by that id in whichever grid it
  // landed in. rAF defers past the commit, same pattern as useProfileMenu.ts's
  // focusTrigger. Unlike that focus, this one is not handed back to where the
  // user just was (#948's case for preventScroll): the switch lands in the
  // other grid, often far away. On the packaged build 3 of 4 toggles left the
  // focused switch out of view, so a keyboard user saw no ring at all. Focus
  // without the browser's own scroll, then centre it explicitly, which also
  // keeps it clear of the sticky unsaved-changes bar at the bottom.
  // Done here rather than in useProfileEditor.tsx: the fix is a pure DOM
  // lookup keyed on data this component already has (the toggled key), with
  // no dependency on anything the editor hook tracks.
  const handleToggleUtility = useCallback(
    (key: string) => {
      onToggleUtility(key)
      window.requestAnimationFrame(() => {
        const moved = document.getElementById(`utility-toggle-${key}`)
        if (!moved) return
        moved.focus({ preventScroll: true })
        moved.scrollIntoView?.({ block: 'center' })
      })
    },
    [onToggleUtility]
  )
  const rowProps = { ...props, onToggleUtility: handleToggleUtility }

  return (
    <div className="space-y-2">
      <p className="text-xs font-medium uppercase tracking-wider text-(--text-muted)">
        Utilities to launch
      </p>

      {availableUtilities.length > 0 ? (
        <div className="space-y-3">
          {enabledUtilityEntries.length > 0 && (
            <div className="grid grid-cols-1 gap-2.5">
              {enabledUtilityEntries.map((entry, index) =>
                renderUtilityRow(rowProps, entry, true, index)
              )}
            </div>
          )}
          {disabledUtilityEntries.length > 0 && (
            <div className="grid grid-cols-1 gap-2.5 border-t border-(--glass-border) pt-3 sm:grid-cols-2">
              {disabledUtilityEntries.map((entry) => renderUtilityRow(rowProps, entry, false))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-(--glass-border) bg-(--glass-bg) px-4 py-4 text-center">
          <p className="text-sm text-(--text-muted)">
            Utility apps appear here once their path is set in Settings.
          </p>
          {props.onOpenAppsSettings && (
            <button
              type="button"
              onClick={props.onOpenAppsSettings}
              className="accent-surface-action action-hover-scale cursor-pointer rounded-lg px-3 py-2 text-xs font-semibold"
            >
              Set Up Utility Apps
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// Extracted as a plain function (not a component) to avoid React treating each
// drag-and-drop row re-render as a remount, which would cancel any in-progress
// drag. The props object is passed explicitly so there's no closure staleness.
function renderUtilityRow(
  props: ProfileUtilitiesSectionProps,
  entry: ProfileUtility,
  isEnabled: boolean,
  orderIndex?: number
) {
  const utility = props.utilityByKey.get(entry.id)

  if (!utility) return null

  const label = props.appNames[utility.key] || utility.name
  // Stable id so the visible name can be tied to the switch via <label htmlFor>
  // (renderUtilityRow is a plain function, so useId() isn't available here).
  const toggleId = `utility-toggle-${utility.key}`
  const iconPath = props.appPaths[utility.key]?.toLowerCase()
  const shellIcon = iconPath ? props.appIconCache[iconPath] : null
  // Bundled-first (#727): a built-in slot's app identity is known, so its
  // curated icon is always at least as correct as an arbitrary
  // shell-extracted exe icon — and shell extraction can "succeed" with a
  // broken image (e.g. Crew Chief's black-square alpha artifact). Only
  // built-ins that declare a bundled `icon` populate utilityIcons (see
  // useSettingsLoad), so custom slots and secondmonitor (no asset yet) fall
  // through to the shell-icon tier unchanged. A bundled data URI that fails
  // to decode is recorded under a namespaced failedIcons key (onError below)
  // so the render falls through instead of showing a broken image.
  const bundledIcon = props.failedIcons[getBundledIconErrorKey(utility.key)]
    ? null
    : props.utilityIcons[utility.key]
  const dropPlacement = props.dropTarget?.id === utility.key ? props.dropTarget.placement : null

  return (
    <div
      key={utility.key}
      draggable={isEnabled}
      onDragStart={(event) => props.onStartUtilityDrag(event, utility.key)}
      onDragOver={(event) => {
        if (isEnabled && props.dragUtilityId && props.dragUtilityId !== utility.key) {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          const bounds = event.currentTarget.getBoundingClientRect()
          const placement = event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after'
          props.onDropTargetChange({ id: utility.key, placement })
        }
      }}
      onDragLeave={(event) => {
        // Only clear when the pointer actually leaves this row's subtree.
        // Without the contains() check, dragging over a child element (e.g.
        // the icon) fires dragLeave on the row and flickers the drop indicator.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          props.onDropTargetChange(props.dropTarget?.id === utility.key ? null : props.dropTarget)
        }
      }}
      onDrop={(event) => {
        event.preventDefault()
        if (props.dragUtilityId && dropPlacement) {
          props.onMoveEnabledUtility(props.dragUtilityId, utility.key, dropPlacement)
          props.onDragUtilityIdChange(null)
          props.onDropTargetChange(null)
        }
      }}
      onDragEnd={() => {
        props.onDragUtilityIdChange(null)
        props.onDropTargetChange(null)
      }}
      className={`accent-subtle-hover group relative flex items-center justify-between rounded-xl bg-(--glass-bg) p-3 ${isEnabled ? 'cursor-grab active:cursor-grabbing' : 'opacity-55'} ${props.dragUtilityId === utility.key ? 'ring-1 ring-(--accent)/35 shadow-[0_0_18px_-14px_var(--accent)]' : ''}`}
    >
      {dropPlacement && (
        <span
          className={`pointer-events-none absolute left-3 right-3 h-0.5 rounded-full bg-(--accent) shadow-[0_0_10px_var(--accent-glow)] ${dropPlacement === 'before' ? '-top-1.5' : '-bottom-1.5'}`}
        />
      )}
      <div className="flex min-w-0 items-center gap-3">
        {isEnabled && typeof orderIndex === 'number' && (
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-(--accent)/15 text-[11px] font-black tabular-nums text-(--accent-text)">
            {orderIndex + 1}
          </span>
        )}
        {/* Keyboard path for reordering — the drag handle is mouse-only (#515). */}
        {isEnabled && typeof orderIndex === 'number' && props.enabledUtilityEntries.length > 1 && (
          <span data-no-row-drag="true" className="flex shrink-0 flex-col gap-0.5">
            <button
              type="button"
              aria-label={`Move ${label} up in launch order`}
              // aria-disabled rather than `disabled`, for both buttons here
              // (#979, the #830 pattern). Moving a companion to either end
              // of the order makes the button just pressed unavailable, and
              // Chromium blurs a focused element that becomes `disabled`, so
              // a keyboard or Narrator user lands on <body> and starts over
              // from the title bar. The handler is dropped at the ends as on
              // the #830 buttons, though the neighbour lookup inside it would
              // no-op there anyway. The attribute is what announces the button
              // as unavailable, and the #830 rule in App.css gives it the
              // disabled look.
              aria-disabled={orderIndex === 0 || undefined}
              onClick={
                orderIndex === 0
                  ? undefined
                  : () => {
                      const previous = props.enabledUtilityEntries[orderIndex - 1]
                      if (previous) props.onMoveEnabledUtility(entry.id, previous.id, 'before')
                    }
              }
              className="reorder-btn icon-action flex h-3.5 w-5 cursor-pointer items-center justify-center rounded"
            >
              <svg width="10" height="6" viewBox="0 0 10 6" fill="none" aria-hidden="true">
                <path
                  d="M1 5L5 1L9 5"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              aria-label={`Move ${label} down in launch order`}
              aria-disabled={orderIndex === props.enabledUtilityEntries.length - 1 || undefined}
              onClick={
                orderIndex === props.enabledUtilityEntries.length - 1
                  ? undefined
                  : () => {
                      const next = props.enabledUtilityEntries[orderIndex + 1]
                      if (next) props.onMoveEnabledUtility(entry.id, next.id, 'after')
                    }
              }
              className="reorder-btn icon-action flex h-3.5 w-5 cursor-pointer items-center justify-center rounded"
            >
              <svg width="10" height="6" viewBox="0 0 10 6" fill="none" aria-hidden="true">
                <path
                  d="M1 1L5 5L9 1"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </span>
        )}
        {/* Decorative drag affordance: aria-hidden + non-focusable, so a
            Tooltip (focus/hover popover) could never surface — a native title
            keeps the mouse hint. Keyboard users reorder via the buttons above. */}
        <div
          title="Drag to reorder"
          className={`icon-action flex h-6 w-5 shrink-0 items-center justify-center rounded ${isEnabled ? 'cursor-grab group-active:cursor-grabbing' : ''}`}
          aria-hidden="true"
        >
          <svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">
            <circle cx="3" cy="3" r="1.2" />
            <circle cx="9" cy="3" r="1.2" />
            <circle cx="3" cy="8" r="1.2" />
            <circle cx="9" cy="8" r="1.2" />
            <circle cx="3" cy="13" r="1.2" />
            <circle cx="9" cy="13" r="1.2" />
          </svg>
        </div>
        <div className="relative flex h-6 w-6 shrink-0 items-center justify-center">
          {bundledIcon ? (
            <img
              src={bundledIcon}
              alt=""
              className="h-full w-full object-contain animate-fade-slide"
              onError={() => props.onIconFailed(getBundledIconErrorKey(utility.key))}
            />
          ) : shellIcon && !props.failedIcons[utility.key] ? (
            <img
              src={shellIcon}
              alt=""
              className="h-full w-full object-contain animate-fade-slide"
              onError={() => props.onIconFailed(utility.key)}
            />
          ) : props.fetchingIcons && !props.failedIcons[utility.key] ? (
            <div className="h-full w-full skeleton-icon animate-pulse" />
          ) : (
            <div className="fallback-initial-icon flex h-full w-full items-center justify-center rounded text-[8px] font-black uppercase transition-colors">
              {label.slice(0, 2)}
            </div>
          )}
        </div>
        <label
          htmlFor={toggleId}
          className="min-w-0 line-clamp-1 cursor-pointer text-sm font-medium opacity-80"
        >
          {label}
        </label>
      </div>
      <span data-no-row-drag="true">
        <Toggle
          id={toggleId}
          checked={isEnabled}
          onChange={() => props.onToggleUtility(utility.key)}
        />
      </span>
    </div>
  )
}
