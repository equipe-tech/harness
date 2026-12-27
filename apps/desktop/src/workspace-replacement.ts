import type { BrowserWindow } from 'electron'

export const workspaceReplacement =
  (
    window: Pick<BrowserWindow, 'isDestroyed' | 'isEnabled' | 'setEnabled'>,
    saveDrafts: () => Promise<boolean | null>,
    canInteract: () => boolean,
  ) =>
  async (replace: () => Promise<void>) => {
    if (!canInteract()) {
      return
    }

    const enabled = window.isEnabled()

    if (enabled) {
      window.setEnabled(false)
    }

    try {
      await saveDrafts()

      if (canInteract()) {
        await replace()
      }
    } finally {
      if (enabled && !window.isDestroyed()) {
        window.setEnabled(true)
      }
    }
  }
