/**
 * Regression test for #476 (caught by the 0.9.9 pre-release smoke test):
 * ConfirmDialog's window-level capture keydown handler mapped Enter to
 * `onSave()` unconditionally and never called `preventDefault()`. Pressing
 * Enter on a focused Cancel button therefore ran BOTH the focused button's
 * native activation (cancel) AND the dialog-level default-confirm (Save &
 * Close) — in the close-window flow the app quit after a keyboard cancel.
 *
 * The fix treats Enter as the default-confirm shortcut only while focus is
 * outside the dialog's buttons; a focused button is left to its own native
 * activation. These tests pin that contract:
 *   1. Enter with a dialog button focused does NOT call `onSave`.
 *   2. Enter with focus elsewhere (dialog container) still confirms.
 *   3. Escape still cancels regardless of focus.
 *
 * #1047 added a yes/no form: without `onDiscard` the dialog draws Save and
 * Cancel only. The same contract is pinned for it, since its one remaining
 * secondary button is now the Cancel the #476 guard has to stay out of.
 */

import { describe, expect, test, vi, beforeEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// useFocusTrap manipulates focus and toggles `inert` on #root; none of that is
// under test here and jsdom lacks pieces of it, so stub it out.
vi.mock('../../src/renderer/src/hooks/useFocusTrap', () => ({
  useFocusTrap: () => {}
}))

import { ConfirmDialog } from '../../src/renderer/src/components/ConfirmDialog'

const onSave = vi.fn()
const onDiscard = vi.fn()
const onCancel = vi.fn()

async function renderDialog(
  form: 'three-way' | 'yes-no' = 'three-way'
): Promise<{ unmount: () => void }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | null = null

  await act(async () => {
    root = createRoot(container)
    root.render(
      form === 'three-way' ? (
        <ConfirmDialog
          isOpen
          title="Unsaved changes"
          message="Save before closing?"
          onSave={onSave}
          onDiscard={onDiscard}
          onCancel={onCancel}
        />
      ) : (
        <ConfirmDialog
          isOpen
          title="Delete Profile"
          message='Delete profile "Race"?'
          saveLabel="Delete Profile"
          cancelLabel="Keep Profile"
          onSave={onSave}
          onCancel={onCancel}
        />
      )
    )
  })

  return {
    unmount: () => {
      act(() => {
        root?.unmount()
      })
      container.remove()
    }
  }
}

function getButton(label: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll('button')).find(
    (candidate) => candidate.textContent === label
  )
  if (!button) throw new Error(`Button "${label}" not found`)
  return button
}

function buttonLabels(): string[] {
  return Array.from(
    document.querySelectorAll('[role="alertdialog"] button'),
    (button) => button.textContent ?? ''
  )
}

function click(target: Element): void {
  act(() => {
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

function pressKey(target: Element, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

describe('ConfirmDialog keyboard activation (#476)', () => {
  beforeEach(() => {
    onSave.mockClear()
    onDiscard.mockClear()
    onCancel.mockClear()
  })

  test('Enter on a focused Cancel button does NOT fire the Save action', async () => {
    const harness = await renderDialog()
    try {
      const cancelButton = getButton('Cancel')
      cancelButton.focus()
      pressKey(cancelButton, 'Enter')

      // Native activation (the click) is the browser's job; the dialog-level
      // shortcut must stay out of the way entirely.
      expect(onSave).not.toHaveBeenCalled()
      expect(onDiscard).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })

  test('Enter on a focused Discard button does NOT fire the Save action', async () => {
    const harness = await renderDialog()
    try {
      const discardButton = getButton('Discard')
      discardButton.focus()
      pressKey(discardButton, 'Enter')

      expect(onSave).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })

  test('Enter with focus outside the buttons confirms via onSave exactly once', async () => {
    const harness = await renderDialog()
    try {
      const dialog = document.querySelector('[role="alertdialog"]')
      if (!dialog) throw new Error('Dialog not found')
      pressKey(dialog, 'Enter')

      expect(onSave).toHaveBeenCalledTimes(1)
      expect(onDiscard).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })

  test('Escape cancels even while a button is focused', async () => {
    const harness = await renderDialog()
    try {
      const saveButton = getButton('Save Changes')
      saveButton.focus()
      pressKey(saveButton, 'Escape')

      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(onSave).not.toHaveBeenCalled()
      expect(onDiscard).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })

  test('mouse click on Cancel fires only onCancel', async () => {
    const harness = await renderDialog()
    try {
      const cancelButton = getButton('Cancel')
      act(() => {
        cancelButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })

      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(onSave).not.toHaveBeenCalled()
      expect(onDiscard).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })
})

describe('ConfirmDialog forms (#1047)', () => {
  beforeEach(() => {
    onSave.mockClear()
    onDiscard.mockClear()
    onCancel.mockClear()
  })

  test('with onDiscard it is a three-way choice: Save, Discard, Cancel', async () => {
    const harness = await renderDialog('three-way')
    try {
      expect(buttonLabels()).toEqual(['Save Changes', 'Discard', 'Cancel'])
    } finally {
      harness.unmount()
    }
  })

  test('without onDiscard it is a yes/no question with one way out', async () => {
    const harness = await renderDialog('yes-no')
    try {
      expect(buttonLabels()).toEqual(['Delete Profile', 'Keep Profile'])
    } finally {
      harness.unmount()
    }
  })

  test('yes/no: Enter on the focused way out does NOT fire the Save action (#476)', async () => {
    const harness = await renderDialog('yes-no')
    try {
      const keepButton = getButton('Keep Profile')
      keepButton.focus()
      pressKey(keepButton, 'Enter')

      expect(onSave).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })

  test('yes/no: Enter with focus outside the buttons confirms exactly once', async () => {
    const harness = await renderDialog('yes-no')
    try {
      const dialog = document.querySelector('[role="alertdialog"]')
      if (!dialog) throw new Error('Dialog not found')
      pressKey(dialog, 'Enter')

      expect(onSave).toHaveBeenCalledTimes(1)
      expect(onCancel).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })

  test('yes/no: Escape, a backdrop click and the way-out button each cancel', async () => {
    const harness = await renderDialog('yes-no')
    try {
      const saveButton = getButton('Delete Profile')
      saveButton.focus()
      pressKey(saveButton, 'Escape')

      const backdrop = document.querySelector('[role="alertdialog"]')?.previousElementSibling
      if (!backdrop) throw new Error('Backdrop not found')
      click(backdrop)

      click(getButton('Keep Profile'))

      expect(onCancel).toHaveBeenCalledTimes(3)
      expect(onSave).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
    }
  })
})

// #879: the profile switch's question starts on Keep Current so that Enter
// closes nothing. Starting focus there is not enough: a click on the message
// text moves focus out of the buttons, and Enter then fell through to the
// default-confirm shortcut and closed the apps. A dialog that starts on its
// Cancel takes Cancel as its default as well.
describe('ConfirmDialog that starts on Cancel (#879)', () => {
  beforeEach(() => {
    onSave.mockClear()
    onCancel.mockClear()
  })

  test('Enter with focus outside the buttons cancels instead of confirming', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ConfirmDialog
          isOpen
          title='Switch to "VR"?'
          message="This closes SimHub."
          saveLabel="Switch Profile"
          cancelLabel="Keep Current"
          initialFocus="cancel"
          onSave={onSave}
          onCancel={onCancel}
        />
      )
    })
    try {
      const dialog = document.querySelector('[role="alertdialog"]')
      if (!dialog) throw new Error('Dialog not found')
      pressKey(dialog, 'Enter')

      expect(onSave).not.toHaveBeenCalled()
      expect(onCancel).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
})
