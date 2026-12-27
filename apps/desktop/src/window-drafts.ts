import { MessageChannelMain } from 'electron'
import type { BrowserWindow } from 'electron'

import { draftFlush, flushDraftsChannel } from './draft-flush.ts'

export const windowDrafts = (window: BrowserWindow, inWorkspace: () => boolean) => {
  const contents = window.webContents

  const flush = draftFlush((settle) => {
    const { port1, port2 } = new MessageChannelMain()

    port1.once('message', ({ data }) => settle(data === null ? null : data === true))

    port1.start()

    try {
      contents.postMessage(flushDraftsChannel, null, [port2])
    } catch {
      port2.close()

      settle(false)
    }

    return () => port1.close()
  })

  return async () => {
    if (window.isDestroyed() || !inWorkspace()) {
      return null
    }

    let saved: boolean | null

    try {
      saved = await flush()

      if (!window.isDestroyed()) {
        contents.session.flushStorageData()
      }
    } catch {
      saved = false
    }

    if (saved === false) {
      process.stderr.write('Could not confirm the last draft save.\n')
    }

    return saved
  }
}
