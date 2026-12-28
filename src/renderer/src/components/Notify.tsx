import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import { getPathDisplayName } from '../../../shared/path'
import { isRecord } from '../lib/config'
import {
  onAppLaunchError,
  onProcessNameMismatchWarning,
  onStrandedConsentPrompts
} from '../lib/electron'
import { formatStrandedConsentPrompts } from '../../../shared/strandedConsentPrompts'
import { getToastDuration, type ToastType } from '../lib/toastDuration'
import { CheckIcon, WarningTriangleIcon, ErrorIcon } from './icons'

type Politeness = 'polite' | 'assertive'

interface Toast {
  id: number
  message: string
  type: ToastType
  duration: number
}

interface NotifyContextValue {
  /**
   * Show a visual toast AND announce its message to screen readers.
   *
   * The toast stays up for its type's usual time (3 s success, 5 s otherwise),
   * or for `durationMs` when given, but never for less than its text takes to
   * read and never for more than 15 s (`getToastDuration`, #1163). Hovering it
   * holds it.
   */
  notify: (message: string, type: ToastType, durationMs?: number) => void
  /**
   * Announce a message to screen readers only (no visual toast) — for state
   * changes that already have their own visible indicator (update pill, a row
   * going green). Errors should pass 'assertive' so they interrupt.
   */
  announce: (message: string, politeness?: Politeness) => void
}

/** Standalone screen-reader announcement (no toast) — shared so consumers like
 *  useUpdateStatus don't redefine (and risk drifting from) this signature. */
export type Announce = NotifyContextValue['announce']

export const NotifyContext = createContext<NotifyContextValue | null>(null)

// Appended to alternating announcements so two identical consecutive messages
// still register as a DOM text change (otherwise a screen reader stays silent on
// the repeat). U+200B is zero-width and not spoken, so it is invisible to both
// sighted and AT users.
const ANNOUNCE_SEPARATOR = '​'

const TOAST_PROGRESS_CLASSES: Record<ToastType, string> = {
  success: 'toast-progress-success',
  warn: 'toast-progress-warn',
  error: 'toast-progress-error'
}

// Module-level counter so ids are unique across full React lifecycle (including
// StrictMode double-mounts) without needing useRef. Never reset to zero so
// old ids cannot collide with new toasts after a re-mount.
let toastId = 0

function formatLaunchErrorToast(data: unknown) {
  if (!isRecord(data)) {
    return 'App launch failed'
  }

  const { app, error } = data
  const appName = typeof app === 'string' ? getPathDisplayName(app) : 'App'
  const errorMessage =
    typeof error === 'string' && error.trim().length > 0 ? error : 'Unknown launch error'

  return `${appName} failed to launch: ${errorMessage}`
}

function formatProcessNameMismatchToast(data: unknown) {
  if (!isRecord(data)) {
    return 'A launched app may be running under a different process name.'
  }

  const { warning } = data
  return typeof warning === 'string' && warning.trim().length > 0
    ? warning
    : 'A launched app may be running under a different process name.'
}

const TOAST_ICONS: Record<ToastType, ReactNode> = {
  success: <CheckIcon width={18} height={18} />,
  warn: <WarningTriangleIcon width={18} height={18} />,
  error: <ErrorIcon width={18} height={18} />
}

const TOAST_STYLES: Record<ToastType, string> = {
  success:
    'border-(--success-border) text-(--success-text) [--glass-surface-fill:color-mix(in_srgb,var(--success-surface),var(--glass-bg-elevated))]',
  warn: 'border-(--warning-border) text-(--warning-text) [--glass-surface-fill:color-mix(in_srgb,var(--warning-surface),var(--glass-bg-elevated))]',
  error:
    'border-(--danger-border) text-(--danger-text) [--glass-surface-fill:color-mix(in_srgb,var(--danger-surface),var(--glass-bg-elevated))]'
}

function ToastCard({
  toast,
  isDismissing,
  onDismiss
}: {
  toast: Toast
  isDismissing: boolean
  onDismiss: (id: number) => void
}) {
  const progressRef = useRef<HTMLSpanElement | null>(null)
  const progressAnimationRef = useRef<Animation | null>(null)
  // Set by the timer effect, called by the hover handlers (#1163).
  const holdRef = useRef<{ hold: () => void; release: () => void } | null>(null)

  // Hovering holds the toast: the timer stops and the progress bar with it, and
  // leaving starts it again with the time that was left, not the full time. A
  // window losing focus does not hold it, so a toast still goes away on its own
  // while the user is in the game. That includes a toast held when the window
  // goes: Alt+Tab or the Windows key move no pointer, so no mouseleave comes,
  // and a blur or the page turning hidden ends the hold instead (Codex on #1188).
  useEffect(() => {
    let remaining = toast.duration
    let startedAt = 0
    let timer: number | undefined
    // Once the time is up the toast is leaving, and a later leave must not
    // start it again.
    let expired = false
    const expire = () => {
      timer = undefined
      expired = true
      onDismiss(toast.id)
    }
    // performance.now(), not Date.now(): the wall clock can move while a toast
    // is up (a time sync, the user setting the clock), and that is not time the
    // toast was on screen (CodeRabbit on #1188).
    const start = () => {
      startedAt = performance.now()
      timer = window.setTimeout(expire, Math.max(remaining, 0))
    }
    // `hold` adds the blur and visibility listeners and every release removes
    // them, so only a held toast listens to the window.
    const release = () => {
      window.removeEventListener('blur', release)
      document.removeEventListener('visibilitychange', releaseIfHidden)
      if (timer !== undefined || expired) return
      start()
      progressAnimationRef.current?.play()
    }
    const releaseIfHidden = () => {
      if (document.visibilityState === 'hidden') release()
    }
    const hold = () => {
      if (timer === undefined) return
      window.clearTimeout(timer)
      timer = undefined
      remaining -= performance.now() - startedAt
      progressAnimationRef.current?.pause()
      window.addEventListener('blur', release)
      document.addEventListener('visibilitychange', releaseIfHidden)
    }
    holdRef.current = { hold, release }
    start()
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', release)
      document.removeEventListener('visibilitychange', releaseIfHidden)
    }
  }, [onDismiss, toast.duration, toast.id])

  useEffect(() => {
    const progressElement = progressRef.current

    if (!progressElement) {
      return undefined
    }

    // Honor reduced-motion: this progress bar is WAAPI-driven, so the CSS
    // reduced-motion rules don't cover it. The toast still auto-dismisses on its
    // own timer; we just skip the shrinking animation. (Optional chaining keeps
    // it safe in jsdom, which doesn't implement matchMedia.)
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      return undefined
    }

    const animation = progressElement.animate([{ width: '100%' }, { width: '0%' }], {
      duration: toast.duration,
      easing: 'linear',
      fill: 'forwards'
    })
    progressAnimationRef.current = animation

    return () => {
      animation.cancel()
      progressAnimationRef.current = null
    }
  }, [toast.duration, toast.id])

  return (
    // The toast is a purely visual echo: the message is spoken through the
    // dedicated live-region announcer (see NotifyProvider), so the whole card is
    // aria-hidden to avoid double-announcement and the old "— dismiss
    // notification" pollution. tabIndex={-1} keeps this focusable control out of
    // the Tab order so it isn't a focusable node inside an aria-hidden subtree;
    // keyboard/AT users rely on the auto-dismiss timer, mouse users can click.
    <button
      type="button"
      aria-hidden="true"
      tabIndex={-1}
      title="Dismiss"
      className={`toast-card glass-surface overflow-hidden relative rounded-[18px] text-left px-[16px] py-[14px] min-w-[280px] max-w-[400px] shadow-[0_8px_30px_#00000050] transition-all duration-250 ease-out ${TOAST_STYLES[toast.type]} ${isDismissing ? 'toast-card-dismissing opacity-0 translate-x-5 scale-95' : 'opacity-100 translate-x-0 scale-100'}`}
      onClick={() => onDismiss(toast.id)}
      onMouseEnter={() => holdRef.current?.hold()}
      onMouseLeave={() => holdRef.current?.release()}
    >
      <div className="flex items-start gap-3.5">
        <span aria-hidden="true" className="shrink-0 mt-0.5 opacity-90">
          {TOAST_ICONS[toast.type]}
        </span>
        <span className="flex-1 text-[13px] font-medium leading-tight">{toast.message}</span>
      </div>
      <span
        ref={progressRef}
        aria-hidden="true"
        className={`toast-progress absolute bottom-0 left-0 h-[3px] w-full opacity-30 ${TOAST_PROGRESS_CLASSES[toast.type]}`}
      />
    </button>
  )
}

export function NotifyProvider({ children }: { children: ReactNode }): ReactNode {
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dismissingToastIds, setDismissingToastIds] = useState<Set<number>>(() => new Set())
  const dismissTimersRef = useRef<Map<number, number>>(new Map())

  // Dedicated screen-reader announcer: two always-rendered visually-hidden live
  // regions. Keeping them mounted (rather than conditionally rendering on a
  // message) is what makes the announcement reliable — the region exists before
  // its text changes. Errors go to the assertive region so they interrupt;
  // everything else is polite.
  const [politeMessage, setPoliteMessage] = useState('')
  const [assertiveMessage, setAssertiveMessage] = useState('')
  const politeAltRef = useRef(false)
  const assertiveAltRef = useRef(false)

  const announce = useCallback<NotifyContextValue['announce']>((message, politeness = 'polite') => {
    if (politeness === 'assertive') {
      assertiveAltRef.current = !assertiveAltRef.current
      setAssertiveMessage(assertiveAltRef.current ? message : message + ANNOUNCE_SEPARATOR)
    } else {
      politeAltRef.current = !politeAltRef.current
      setPoliteMessage(politeAltRef.current ? message : message + ANNOUNCE_SEPARATOR)
    }
  }, [])

  const removeToast = useCallback((id: number) => {
    const dismissTimer = dismissTimersRef.current.get(id)

    if (dismissTimer) {
      window.clearTimeout(dismissTimer)
      dismissTimersRef.current.delete(id)
    }

    setToasts((current) => current.filter((toast) => toast.id !== id))
    setDismissingToastIds((current) => {
      const next = new Set(current)
      next.delete(id)
      return next
    })
  }, [])

  // Two-phase dismiss: first set the id as "dismissing" so the card plays its
  // exit animation (CSS opacity/translate/scale transition), then actually
  // remove it from state after 250 ms. The guard on has(id) prevents a
  // double-click or auto-timeout from resetting the animation mid-flight.
  const dismissToast = useCallback(
    (id: number) => {
      if (dismissTimersRef.current.has(id)) {
        return
      }

      setDismissingToastIds((current) => new Set(current).add(id))
      const timer = window.setTimeout(() => {
        dismissTimersRef.current.delete(id)
        removeToast(id)
      }, 250)

      dismissTimersRef.current.set(id, timer)
    },
    [removeToast]
  )

  useEffect(() => {
    const dismissTimers = dismissTimersRef.current

    return () => {
      dismissTimers.forEach((timer) => window.clearTimeout(timer))
      dismissTimers.clear()
    }
  }, [])

  const notify = useCallback<NotifyContextValue['notify']>(
    (message, type, durationMs) => {
      const toast: Toast = {
        id: ++toastId,
        message,
        type,
        duration: getToastDuration(message, type, durationMs)
      }

      setToasts((current) => [...current, toast])
      // Speak the same message through the live-region announcer; errors
      // interrupt (assertive), success/warn wait their turn (polite).
      announce(message, type === 'error' ? 'assertive' : 'polite')
    },
    [announce]
  )

  useEffect(() => {
    return onAppLaunchError((data: unknown) => {
      notify(formatLaunchErrorToast(data), 'error')
    })
  }, [notify])

  useEffect(() => {
    return onProcessNameMismatchWarning((data: unknown) => {
      notify(formatProcessNameMismatchToast(data), 'warn')
    })
  }, [notify])

  // Here rather than at the profile-switching callers because cancelling a
  // pending elevated launch is a side effect of switching, not the thing the
  // user asked for, and the callers that can trigger it have no reason to
  // suspect they owe the user a message (#782). Main pushes the count; this is
  // the surface that composes the wording, like the tray's native dialog does
  // for the same count on the Close Apps path. The row's switch is the
  // exception: `set-active-profile` returns the count to it, because the switch
  // has a toast of its own and two would overwrite each other in the live
  // region (#879).
  useEffect(() => {
    return onStrandedConsentPrompts((count: number) => {
      const message = formatStrandedConsentPrompts(count)
      if (message) {
        notify(message, 'warn')
      }
    })
  }, [notify])

  const value = useMemo(() => ({ notify, announce }), [notify, announce])

  return (
    <NotifyContext.Provider value={value}>
      {children}
      {createPortal(
        <>
          {/* Always-rendered visually-hidden announcer. It MUST be portaled to
              document.body (a sibling of #root) rather than rendered inline:
              useFocusTrap marks #root `inert` while any modal is open, and
              aria-live mutations inside an inert subtree are not announced — so
              an inline announcer would go silent for screen-reader users for
              every notify()/announce() fired while a dialog is up (e.g. a save
              failure that keeps the close-confirm dialog open). role + aria-live
              are stated explicitly (role=status implies polite, role=alert
              implies assertive) for cross-AT reliability; aria-atomic so the
              full message is re-read on every change. */}
          <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {politeMessage}
          </div>
          <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
            {assertiveMessage}
          </div>
          {/* Visual-only toast stack — aria-hidden because the announcer above
              carries the message to assistive tech. */}
          <div
            aria-hidden="true"
            className="fixed right-[25px] bottom-[25px] flex flex-col gap-3 z-9999"
          >
            {toasts.map((toast) => (
              <ToastCard
                key={toast.id}
                toast={toast}
                isDismissing={dismissingToastIds.has(toast.id)}
                onDismiss={dismissToast}
              />
            ))}
          </div>
        </>,
        document.body
      )}
    </NotifyContext.Provider>
  )
}

export function useNotify(): NotifyContextValue {
  const context = useContext(NotifyContext)

  if (!context) {
    throw new Error('useNotify must be used within NotifyProvider')
  }

  return context
}
