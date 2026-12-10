import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ConfirmDialog } from './ConfirmDialog'
import { ProfileBehaviorSection } from './profile-editor/ProfileBehaviorSection'
import { ProfileEditorActions } from './profile-editor/ProfileEditorActions'
import { ProfileNameSection } from './profile-editor/ProfileNameSection'
import { ProfileUtilitiesSection } from './profile-editor/ProfileUtilitiesSection'
import { ProcessTrackingSection } from './profile-editor/ProcessTrackingSection'
import { useAppDirty } from '../contexts/AppDirtyContext'
import { useProfileEditor, type ProfileEditorProps } from '../hooks/useProfileEditor'

// The unsaved-changes bar lives at the App level now (#423) so it can pin to
// the viewport bottom even when the editor card itself doesn't overflow the
// scroll container. ProfileEditor's dirty state still flows into
// AppDirtyContext via reportProfileEditorDirty, and the app-level bar reacts
// to that.

/**
 * A row action that replaces the profile on screen while the editor stays open:
 * a switch from the row's menu, or a new profile created there (#924).
 */
export type UnsavedEditsAction = { kind: 'switch'; profileName?: string } | { kind: 'create' }

/**
 * Asks about the editor's unsaved edits before such an action. Null when there
 * is nothing to ask; otherwise whether to go ahead: true after Save (the edits
 * are written by then) or Discard, false after Cancel or a refused save.
 * Discard changes nothing by itself: the edits go when the action replaces the
 * profile on screen, so a step that stops the action first leaves them (#879).
 */
export type UnsavedEditsGuard = (action: UnsavedEditsAction) => Promise<boolean> | null

export function ProfileEditor(
  props: ProfileEditorProps & {
    /** Where the row registers to ask before its menu replaces this profile (#924). */
    onUnsavedEditsGuard?: (guard: UnsavedEditsGuard | null) => void
    /** Opens Settings at Utility Apps, from the empty apps list (#1093). */
    onOpenAppsSettings?: () => void
  }
): ReactNode {
  // What a close requested from outside runs once the editor has closed, set
  // only while its Unsaved Changes dialog is open: the opening of another
  // row's editor, which closes this one (#980). Every close goes through here.
  const afterCloseRef = useRef<(() => void) | null>(null)
  const { onClose: closeRowEditor } = props
  const onClose = useCallback(() => {
    const then = afterCloseRef.current
    afterCloseRef.current = null
    closeRowEditor()
    then?.()
  }, [closeRowEditor])
  const editor = useProfileEditor({ ...props, onClose })
  const {
    reportProfileEditorDirty,
    registerSaveHandler,
    registerDiscardHandler,
    registerProfileEditorCloseRequestHandler
  } = useAppDirty()
  const scopeId = `${props.gameKey}:${props.activeProfileId}`
  const { onDiscarded, onReverted, onLoaded, onUnsavedEditsGuard, isSwitching } = props
  const { isDirty, handleSave, handleCloseAttempt } = editor
  const [unsavedEditsAsk, setUnsavedEditsAsk] = useState<{
    action: UnsavedEditsAction
    answer: (proceed: boolean) => void
  } | null>(null)

  // Field edits only: a switch keeps a "+" profile on purpose (#453, #980).
  const { hasEdits } = editor
  useEffect(() => {
    if (!onUnsavedEditsGuard) return
    onUnsavedEditsGuard((action) =>
      hasEdits ? new Promise((answer) => setUnsavedEditsAsk({ action, answer })) : null
    )
    return () => onUnsavedEditsGuard(null)
  }, [hasEdits, onUnsavedEditsGuard])

  // An editor that goes away while it asks (a remount from the store) answers
  // Cancel, so the row's action does not wait on a dialog that is gone.
  const unsavedEditsAskRef = useRef(unsavedEditsAsk)
  useEffect(() => {
    unsavedEditsAskRef.current = unsavedEditsAsk
  }, [unsavedEditsAsk])
  useEffect(() => () => unsavedEditsAskRef.current?.answer(false), [])
  const answerUnsavedEdits = (proceed: boolean) => {
    unsavedEditsAsk?.answer(proceed)
    setUnsavedEditsAsk(null)
  }
  const switchTarget =
    unsavedEditsAsk?.action.kind === 'switch' ? unsavedEditsAsk.action.profileName : undefined
  const isSwitchAsk = unsavedEditsAsk?.action.kind === 'switch'

  useEffect(() => {
    if (!editor.loading) onLoaded?.()
  }, [editor.loading, onLoaded])

  useEffect(() => {
    reportProfileEditorDirty(scopeId, isDirty)
    return () => {
      reportProfileEditorDirty(scopeId, false)
    }
  }, [scopeId, isDirty, reportProfileEditorDirty])

  useEffect(() => {
    if (!isDirty) {
      registerSaveHandler('profile-editor', null)
      return
    }
    // Not while the row switches away (CodeRabbit on #1136): a save from the
    // bar or a Save All writes this profile as the active one, and landing
    // after the switch's commit it would switch back. Its edits were already
    // answered (Save & Switch saved them, Discard & Switch gave them up), and
    // a "+" profile is kept by the switch.
    if (isSwitching) {
      registerSaveHandler('profile-editor', null)
      return
    }
    registerSaveHandler('profile-editor', () => handleSave(false))
    return () => {
      registerSaveHandler('profile-editor', null)
    }
  }, [isDirty, isSwitching, handleSave, registerSaveHandler])

  useEffect(() => {
    // Only register the discard handler when this editor actually has dirty
    // state. Otherwise a Settings-scope discard would invoke onClose() here
    // and close a clean-but-open profile editor in the hidden Games pane,
    // dropping user context for no reason.
    if (!isDirty) {
      registerDiscardHandler('profile-editor', null)
      return
    }
    registerDiscardHandler('profile-editor', async (intent) => {
      // Not while the row switches away (#924): its commit is about to drop
      // the edits anyway, and it keeps a "+" profile that a discard here
      // would remove, racing the commit for which profile ends up active.
      if (isSwitching) return
      // The sticky bar's Discard means "drop the edits", not "leave": closing
      // there made the user reopen the editor to carry on (#951). A discard
      // on the way out (tab switch, close dialog) still closes.
      if (intent !== 'revert') onClose()
      // Chain the owner's async discard work (removing a pending "+" profile
      // from the store, #478) so requestDiscardAll resolves only after the
      // store has settled — the App-level discard may bump refreshKey right
      // after, and the remounted GameList must not reload the orphan.
      await onDiscarded?.()
      // The in-place reload waits for that same cleanup: remounting first
      // reloaded a pending "+" profile that was about to be deleted, and
      // edits made in that window vanished with it (Codex on PR #1016).
      if (intent === 'revert') onReverted?.()
    })
    return () => {
      registerDiscardHandler('profile-editor', null)
    }
  }, [isDirty, isSwitching, onClose, onDiscarded, onReverted, registerDiscardHandler])

  useEffect(() => {
    // Always route external close requests (GameRow toggle X, etc.) through
    // handleCloseAttempt so the editor's own dirty-confirm dialog fires when
    // there are unsaved edits. Without this the X button just unmounts the
    // editor and silently drops user changes (#427).
    registerProfileEditorCloseRequestHandler((then) => {
      // Refused whole while the row switches, or `then` would wait here and
      // run on some later, unrelated close.
      if (isSwitching) return
      afterCloseRef.current = then ?? null
      handleCloseAttempt()
    })
    return () => {
      registerProfileEditorCloseRequestHandler(null)
    }
  }, [handleCloseAttempt, isSwitching, registerProfileEditorCloseRequestHandler])

  const headingId = useId()

  if (editor.loading) return null

  return (
    <div
      role="region"
      aria-labelledby={headingId}
      className="glass-surface-elevated animate-fade-slide relative rounded-[20px] p-5"
    >
      <div className="mb-5">
        <h2 id={headingId} className="text-lg font-semibold text-(--text-primary)">
          Edit Profile
        </h2>
      </div>

      <div className="space-y-5">
        <ProfileNameSection
          profileName={editor.profileName}
          onProfileNameChange={editor.setProfileName}
          onCreateProfile={props.onCreateProfile ? editor.handleCreateProfileAttempt : undefined}
        />

        <ProfileUtilitiesSection
          appPaths={editor.appPaths}
          appNames={editor.appNames}
          appIconCache={editor.appIconCache}
          utilityIcons={editor.utilityIcons}
          failedIcons={editor.failedIcons}
          fetchingIcons={editor.fetchingIcons}
          dragUtilityId={editor.dragUtilityId}
          dropTarget={editor.dropTarget}
          utilityByKey={editor.utilityByKey}
          availableUtilities={editor.availableUtilities}
          enabledUtilityEntries={editor.enabledUtilityEntries}
          disabledUtilityEntries={editor.disabledUtilityEntries}
          onToggleUtility={editor.handleToggleUtility}
          onMoveEnabledUtility={editor.moveEnabledUtility}
          onStartUtilityDrag={editor.startUtilityDrag}
          onDropTargetChange={editor.setDropTarget}
          onDragUtilityIdChange={editor.setDragUtilityId}
          onIconFailed={editor.handleIconFailed}
          onOpenAppsSettings={props.onOpenAppsSettings}
        />

        <ProfileBehaviorSection
          launchAutomatically={editor.launchAutomatically}
          gameArgs={editor.gameArgs}
          gamePosition={editor.gamePosition}
          trackingEnabled={editor.trackingEnabled}
          closeAppsOnGameExit={editor.closeAppsOnGameExit}
          onLaunchAutomaticallyChange={editor.setLaunchAutomatically}
          onGameArgsChange={editor.setGameArgs}
          onGamePositionChange={editor.setGamePosition}
          onTrackingEnabledChange={editor.setTrackingEnabled}
          onCloseAppsOnGameExitChange={editor.setCloseAppsOnGameExit}
        />

        <ProcessTrackingSection
          trackingEnabled={editor.trackingEnabled}
          killControlsEnabled={editor.killControlsEnabled}
          relaunchControlsEnabled={editor.relaunchControlsEnabled}
          trackedProcessPaths={editor.trackedProcessPaths}
          onKillControlsEnabledChange={editor.setKillControlsEnabled}
          onRelaunchControlsEnabledChange={editor.setRelaunchControlsEnabled}
          onAddTrackedProcess={editor.handleAddTrackedProcess}
          onBrowseTrackedProcess={editor.handleBrowseTrackedProcess}
          onRemoveTrackedProcess={editor.handleRemoveTrackedProcess}
          onTrackedProcessPathChange={editor.handleTrackedProcessPathChange}
        />

        <ProfileEditorActions
          isDirty={editor.isDirty}
          canDeleteProfile={editor.profileCount > 1}
          onSave={() => editor.handleSave(false)}
          onCloseAttempt={editor.handleCloseAttempt}
          onDeleteProfile={editor.handleDeleteProfile}
        />
      </div>

      <ConfirmDialog
        isOpen={editor.showConfirm}
        title="Unsaved Changes"
        message="You have unsaved changes in this profile. Do you want to save them before leaving?"
        onSave={() => editor.handleSave(false)}
        onDiscard={() => {
          editor.setShowConfirm(false)
          onClose()
        }}
        onCancel={() => {
          afterCloseRef.current = null
          editor.setShowConfirm(false)
        }}
      />

      <ConfirmDialog
        isOpen={editor.showNewProfileConfirm}
        title="Unsaved Changes"
        message="You have unsaved changes in this profile. Save or discard them before creating a new profile?"
        saveLabel="Save & Create New"
        discardLabel="Discard & Create New"
        onSave={async () => {
          editor.setShowNewProfileConfirm(false)
          const saved = await editor.handleSaveOnly()
          if (saved && props.onCreateProfile) {
            props.onCreateProfile()
          }
        }}
        onDiscard={() => {
          editor.setShowNewProfileConfirm(false)
          props.onCreateProfile?.()
        }}
        onCancel={() => editor.setShowNewProfileConfirm(false)}
      />

      <ConfirmDialog
        isOpen={unsavedEditsAsk !== null}
        title="Unsaved Changes"
        message={
          isSwitchAsk
            ? `You have unsaved changes in this profile. Save them before switching to ${switchTarget ? `"${switchTarget}"` : 'another profile'}?`
            : 'You have unsaved changes in this profile. Save or discard them before creating a new profile?'
        }
        saveLabel={isSwitchAsk ? 'Save & Switch' : 'Save & Create New'}
        discardLabel={isSwitchAsk ? 'Discard & Switch' : 'Discard & Create New'}
        onSave={async () => {
          const ask = unsavedEditsAsk
          setUnsavedEditsAsk(null)
          // A refused save keeps the edits on screen and stops the action.
          ask?.answer(await editor.handleSaveOnly())
        }}
        onDiscard={() => answerUnsavedEdits(true)}
        onCancel={() => answerUnsavedEdits(false)}
      />

      <ConfirmDialog
        isOpen={editor.showLaunchConfirm}
        title="Unsaved Changes"
        message="You have unsaved changes in this profile. Do you want to save them before launching?"
        saveLabel="Save Changes & Launch"
        discardLabel="Launch Without Saving"
        onSave={() => editor.handleSave(true)}
        onDiscard={editor.handleDiscardAndLaunch}
        onCancel={() => editor.setShowLaunchConfirm(false)}
      />

      <ConfirmDialog
        isOpen={editor.profileDeleteConfirm !== null}
        title="Delete Profile"
        message={`Delete profile "${editor.profileDeleteConfirm?.profileName || ''}"?`}
        saveLabel="Delete Profile"
        cancelLabel="Keep Profile"
        saveClassName="danger-action"
        onSave={editor.confirmDeleteProfile}
        onCancel={() => editor.setProfileDeleteConfirm(null)}
      />
    </div>
  )
}
