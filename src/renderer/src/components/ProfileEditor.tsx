import { useEffect, useId, type ReactNode } from 'react'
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

export function ProfileEditor(props: ProfileEditorProps): ReactNode {
  const editor = useProfileEditor(props)
  const {
    reportProfileEditorDirty,
    registerSaveHandler,
    registerDiscardHandler,
    registerProfileEditorCloseRequestHandler
  } = useAppDirty()
  const scopeId = `${props.gameKey}:${props.activeProfileId}`
  const { onClose, onDiscarded, onReverted, onLoaded } = props
  const { isDirty, handleSave, handleCloseAttempt } = editor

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
    registerSaveHandler('profile-editor', () => handleSave(false))
    return () => {
      registerSaveHandler('profile-editor', null)
    }
  }, [isDirty, handleSave, registerSaveHandler])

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
  }, [isDirty, onClose, onDiscarded, onReverted, registerDiscardHandler])

  useEffect(() => {
    // Always route external close requests (GameRow toggle X, etc.) through
    // handleCloseAttempt so the editor's own dirty-confirm dialog fires when
    // there are unsaved edits. Without this the X button just unmounts the
    // editor and silently drops user changes (#427).
    registerProfileEditorCloseRequestHandler(() => {
      handleCloseAttempt()
    })
    return () => {
      registerProfileEditorCloseRequestHandler(null)
    }
  }, [handleCloseAttempt, registerProfileEditorCloseRequestHandler])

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
          props.onClose()
        }}
        onCancel={() => editor.setShowConfirm(false)}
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
        discardLabel="Keep Profile"
        saveClassName="danger-action"
        discardClassName="neutral-action"
        onSave={editor.confirmDeleteProfile}
        onDiscard={() => editor.setProfileDeleteConfirm(null)}
        onCancel={() => editor.setProfileDeleteConfirm(null)}
      />
    </div>
  )
}
