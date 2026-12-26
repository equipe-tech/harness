import { MessageChannelMain } from 'electron'
import type { BrowserWindow } from 'electron'

import { draftFlush, flushDraftsChannel } from './draft-flush.ts'

export const windowDrafts = (window: BrowserWindow, inWorkspace: () => boolean) => {
  const contents = window.webContents

  const flush = draftFlush((settle) => {
    const { port1, port2 } = new MessageChannelMain()

    port1.once('message', ({ data }) => settle(data === true))

    port1.start()

    contents.postMessage(flushDraftsChannel, null, [port2])

    return () => port1.close()
  })

  return async () => {
    if (window.isDestroyed() || !inWorkspace()) {
      return
    }

    const saved = await flush()

    if (!window.isDestroyed()) {
      contents.session.flushStorageData()
    }

    if (!saved) {
      process.stderr.write('Could not confirm the last draft save.\n')
    }
  }
}
