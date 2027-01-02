import { contextBridge, ipcRenderer } from 'electron'

import { flushDraftsChannel } from './draft-flush.ts'
import { draftReply } from './draft-reply.ts'
import { nodeChannels, pairingKey } from './node-channels.ts'
import { updateChannels } from './update-channels.ts'

declare const location: Pick<URL, 'protocol' | 'pathname'>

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

const nodeBridge = () => {
  const saved = localStorage.getItem(pairingKey)
  let active = saved !== null

  const revoke = () => {
    if (active) {
      active = false

      ipcRenderer.send(nodeChannels.revoke)
    }
  }

  const current = () => {
    if (active && localStorage.getItem(pairingKey) !== saved) {
      revoke()
    }

    return active
  }

  addEventListener('storage', current)

  const send = (request: unknown) => {
    if (current()) {
      ipcRenderer.send(nodeChannels.request, JSON.stringify(request))
    }
  }

  addEventListener('online', () => send({ _tag: 'Wake', verify: true }))

  return {
    revoke,
    send,
    subscribe: (listener: (event: unknown) => void) => {
      const forward = (_event: unknown, value: unknown) => {
        if (current()) {
          listener(value)
        }
      }

      ipcRenderer.on(nodeChannels.event, forward)

      return () => {
        ipcRenderer.off(nodeChannels.event, forward)
      }
    },
  }
}

contextBridge.exposeInMainWorld('harnessDesktop', {
  ...(process.isMainFrame &&
    location.protocol === 'http:' &&
    location.pathname === '/' && {
      nodes: nodeBridge(),
    }),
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
