import { contextBridge, ipcRenderer } from 'electron'

import { flushDraftsChannel } from './draft-flush.ts'
import { draftReply } from './draft-reply.ts'
import { nodeChannels } from './node-channels.ts'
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

let replyToFlush = draftReply()

ipcRenderer.on(flushDraftsChannel, ({ ports }) => {
  const reply = ports[0]

  if (reply) {
    replyToFlush(reply)
  }
})

const nodes = {
  send: (request: unknown) => ipcRenderer.send(nodeChannels.request, JSON.stringify(request)),
  subscribe: (listener: (event: unknown) => void) => {
    const forward = (_event: unknown, value: unknown) => listener(value)

    ipcRenderer.on(nodeChannels.event, forward)

    return () => {
      ipcRenderer.off(nodeChannels.event, forward)
    }
  },
}

contextBridge.exposeInMainWorld('harnessDesktop', {
  ...(process.isMainFrame && { nodes }),
  ...(process.argv.includes('--harness-updates') && { updates }),
  onFlushDrafts: (listener: () => Promise<boolean>) => {
    const handler = draftReply(listener)

    replyToFlush = handler

    return () => {
      if (replyToFlush === handler) {
        replyToFlush = draftReply()
      }
    }
  },
})
