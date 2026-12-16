import { contextBridge, ipcRenderer } from 'electron'

import { updateChannels } from './update-channels.ts'

contextBridge.exposeInMainWorld('harnessDesktop', {
  updates: {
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
  },
})
