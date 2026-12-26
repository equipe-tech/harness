import { contextBridge, ipcRenderer } from 'electron'

import { flushDraftsChannel } from './draft-flush.ts'
import { updateChannels } from './update-channels.ts'

const updates = {
  read: () => ipcRenderer.invoke(updateChannels.read),
  check: () => ipcRenderer.invoke(updateChannels.check),
  install: (request: unknown) => ipcRenderer.invoke(updateChannels.install, request),
  subscribe: (listener: (state: unknown) => void) => {
    const forward = (_event: unknown, state: unknown) => listener(state)

    ipcRenderer.on(updateChannels.changed, forward)

    return () => {
      ipcRenderer.off(updateChannels.changed, forward)
    }
  },
}

let flush: (() => Promise<boolean>) | undefined

const replyToFlush = async ({ ports }: Electron.IpcRendererEvent) => {
  const reply = ports[0]

  if (reply) {
    try {
      reply.postMessage((await flush?.()) === true)
    } catch {
      reply.postMessage(false)
    } finally {
      reply.close()
    }
  }
}

ipcRenderer.on(flushDraftsChannel, (event) => void replyToFlush(event))

contextBridge.exposeInMainWorld('harnessDesktop', {
  ...(process.argv.includes('--harness-updates') && { updates }),
  onFlushDrafts: (listener: () => Promise<boolean>) => {
    flush = listener

    return () => {
      if (flush === listener) {
        flush = undefined
      }
    }
  },
})
