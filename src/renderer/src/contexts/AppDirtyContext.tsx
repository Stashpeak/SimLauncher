import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'

export type DirtyScopeId = 'settings' | string

export type SaveHandler = () => Promise<boolean> | boolean

/**
 * Why the edits are being thrown away. `revert` is the sticky bar's Discard:
 * the user wants the edits gone and to carry on where they are, so an open
 * profile editor stays open on its stored values (#951). `leave` is a discard
 * on the way out (tab switch, close dialog), where closing is the point.
 */
export type DiscardIntent = 'revert' | 'leave'

export type DiscardHandler = (intent: DiscardIntent) => Promise<void> | void

export interface AppDirtyContextValue {
  isAnyDirty: boolean
  isSettingsDirty: boolean
  isProfileEditorDirty: boolean
  activeProfileEditorScope: string | null
  reportSettingsDirty: (isDirty: boolean) => void
  reportProfileEditorDirty: (scopeId: string, isDirty: boolean) => void
  registerSaveHandler: (scope: 'settings' | 'profile-editor', handler: SaveHandler | null) => void
  registerDiscardHandler: (
    scope: 'settings' | 'profile-editor',
    handler: DiscardHandler | null
  ) => void
  /**
   * Runs every registered save handler in turn and returns `true` only if every
   * handler reported success. Handlers report failure either by returning
   * `false` or by throwing — both are treated as a failed save so the caller
   * can keep dirty UI/dialogs open and surface an error toast.
   */
  requestSaveAll: () => Promise<boolean>
  /**
   * Runs every registered discard handler and resolves once their async work
   * (e.g. removing a pending "+" profile from the store, #478) has completed.
   * Callers that remount state afterwards (refreshKey bump) must await this so
   * the remounted views reload a store the discards have already settled.
   * `intent` reaches every handler; it defaults to `leave`, the behaviour
   * every discard had before #951.
   */
  requestDiscardAll: (intent?: DiscardIntent) => Promise<void>
  /**
   * Routes external "close the profile editor" requests (e.g. the toggle X
   * button in GameRowActions) through the editor's own dirty-confirm flow,
   * instead of letting the caller unmount the editor and lose unsaved edits.
   * When no handler is registered (no editor open), the call is a no-op.
   * `then` runs once the editor has closed, and never if the user cancels:
   * opening another row's editor closes this one, and passes its own opening
   * here so that it waits for the answer (#980).
   */
  registerProfileEditorCloseRequestHandler: (handler: ((then?: () => void) => void) | null) => void
  requestProfileEditorClose: (then?: () => void) => boolean
}

const AppDirtyContext = createContext<AppDirtyContextValue | null>(null)

export function AppDirtyProvider({ children }: { children: ReactNode }): ReactNode {
  const [isSettingsDirty, setIsSettingsDirty] = useState(false)
  const [profileEditorDirtyScope, setProfileEditorDirtyScope] = useState<string | null>(null)
  // Handlers live in refs (not state) so re-registering on every parent render
  // does not trigger a Provider state update, which would cascade re-renders
  // through every consumer of `useAppDirty()` and create a rerender loop when
  // the underlying handler reference is unstable (e.g. an unmemoized
  // `handleSave` from a hook).
  const settingsSaveHandlerRef = useRef<SaveHandler | null>(null)
  const profileSaveHandlerRef = useRef<SaveHandler | null>(null)
  const settingsDiscardHandlerRef = useRef<DiscardHandler | null>(null)
  const profileDiscardHandlerRef = useRef<DiscardHandler | null>(null)
  const profileCloseRequestHandlerRef = useRef<((then?: () => void) => void) | null>(null)

  const reportSettingsDirty = useCallback((isDirty: boolean) => {
    setIsSettingsDirty(isDirty)
  }, [])

  const reportProfileEditorDirty = useCallback((scopeId: string, isDirty: boolean) => {
    setProfileEditorDirtyScope((current) => {
      if (isDirty) {
        return scopeId
      }
      return current === scopeId ? null : current
    })
  }, [])

  const registerSaveHandler = useCallback(
    (scope: 'settings' | 'profile-editor', handler: SaveHandler | null) => {
      if (scope === 'settings') {
        settingsSaveHandlerRef.current = handler
      } else {
        profileSaveHandlerRef.current = handler
      }
    },
    []
  )

  const registerDiscardHandler = useCallback(
    (scope: 'settings' | 'profile-editor', handler: DiscardHandler | null) => {
      if (scope === 'settings') {
        settingsDiscardHandlerRef.current = handler
      } else {
        profileDiscardHandlerRef.current = handler
      }
    },
    []
  )

  const runHandler = useCallback(async (handler: SaveHandler | null): Promise<boolean> => {
    if (!handler) {
      return true
    }
    try {
      const result = await handler()
      return result !== false
    } catch (err) {
      console.error('Dirty-scope save handler threw', err)
      return false
    }
  }, [])

  const requestSaveAll = useCallback(async (): Promise<boolean> => {
    const profileOk = await runHandler(profileSaveHandlerRef.current)
    const settingsOk = await runHandler(settingsSaveHandlerRef.current)
    return profileOk && settingsOk
  }, [runHandler])

  const requestDiscardAll = useCallback(async (intent: DiscardIntent = 'leave'): Promise<void> => {
    // A throwing discard handler must not block the other scope's discard —
    // mirror runHandler's containment, but there is no success to report.
    try {
      await profileDiscardHandlerRef.current?.(intent)
    } catch (err) {
      console.error('Profile discard handler threw', err)
    }
    try {
      await settingsDiscardHandlerRef.current?.(intent)
    } catch (err) {
      console.error('Settings discard handler threw', err)
    }
  }, [])

  const registerProfileEditorCloseRequestHandler = useCallback(
    (handler: ((then?: () => void) => void) | null) => {
      profileCloseRequestHandlerRef.current = handler
    },
    []
  )

  const requestProfileEditorClose = useCallback((then?: () => void): boolean => {
    const handler = profileCloseRequestHandlerRef.current
    if (!handler) {
      return false
    }
    handler(then)
    return true
  }, [])

  const value = useMemo<AppDirtyContextValue>(
    () => ({
      isAnyDirty: isSettingsDirty || profileEditorDirtyScope !== null,
      isSettingsDirty,
      isProfileEditorDirty: profileEditorDirtyScope !== null,
      activeProfileEditorScope: profileEditorDirtyScope,
      reportSettingsDirty,
      reportProfileEditorDirty,
      registerSaveHandler,
      registerDiscardHandler,
      requestSaveAll,
      requestDiscardAll,
      registerProfileEditorCloseRequestHandler,
      requestProfileEditorClose
    }),
    [
      isSettingsDirty,
      profileEditorDirtyScope,
      reportSettingsDirty,
      reportProfileEditorDirty,
      registerSaveHandler,
      registerDiscardHandler,
      requestSaveAll,
      requestDiscardAll,
      registerProfileEditorCloseRequestHandler,
      requestProfileEditorClose
    ]
  )

  return <AppDirtyContext.Provider value={value}>{children}</AppDirtyContext.Provider>
}

export function useAppDirty(): AppDirtyContextValue {
  const context = useContext(AppDirtyContext)
  if (!context) {
    throw new Error('useAppDirty must be used within AppDirtyProvider')
  }
  return context
}
