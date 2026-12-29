import { dialog } from 'electron'
import type { BrowserWindow } from 'electron'

import type { serviceAction } from './navigation.ts'

type Action = NonNullable<ReturnType<typeof serviceAction>>

const prompts = {
  install: {
    button: 'Install service',
    message: 'Run Harness as a background service?',
    detail:
      'The server will start at login with your permissions and keep running when you quit Harness.',
  },
  restart: {
    button: 'Restart service',
    message: 'Restart the background service?',
    detail: 'Harness will reconnect when the new server is ready.',
  },
  uninstall: {
    button: 'Uninstall service',
    message: 'Remove the background service?',
    detail:
      'The server will run in this app instead. Quitting Harness will stop it. Your threads and credentials will be kept.',
  },
}

export const confirmServiceUpgrade = async (action: 'connect' | 'restart') => {
  const retry = action === 'connect'

  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: retry
      ? 'Could not verify the background service.'
      : 'Restart the background service to use the updated Harness?',
    detail: retry
      ? 'Try again to check the service without interrupting active runs.'
      : 'Restarting interrupts active runs for all clients, and runs active in the last hour continue on the new server, up to five times for each message. Quit Harness to leave the service running and reopen it when your runs finish.',
    buttons: ['Quit Harness', retry ? 'Try again' : 'Restart service'],
    defaultId: 0,
    cancelId: 0,
  })

  return response === 1
}

export const confirmService = async (window: BrowserWindow, action: Action) => {
  const { button, message, detail } = prompts[action]

  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message,
    detail: `${detail}\n\nThis interrupts active runs for all clients and reloads the workspace. Runs active in the last hour continue on the next server, up to five times for each message. Others wait for Retry.`,
    buttons: ['Cancel', button],
    defaultId: 0,
    cancelId: 0,
  })

  return response === 1
}
