import { DesktopUpdateInstall } from '@harness/contracts/desktop-update'
import { Option, Schema } from 'effect'
import { app, dialog, ipcMain, Menu, MenuItem, powerMonitor } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { autoUpdater } from 'electron-updater'

import { releaseNotesText, releaseUrl } from './release-notes.ts'
import { isStableUpgrade, stableUpdates } from './stable-update.ts'
import { updateChannels } from './update-channels.ts'
import { installRecord } from './update-install-record.ts'

const decodeInstall = Schema.decodeUnknownOption(DesktopUpdateInstall)

const configure = () => {
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease = false

  autoUpdater.allowDowngrade = false

  const supported = autoUpdater.isUpdateSupported

  autoUpdater.isUpdateSupported = (info) =>
    isStableUpgrade(app.getVersion(), info.version) && supported(info)
}

const runs = (count: number) => `${count} active ${count === 1 ? 'run' : 'runs'}`

const restartDetail = (owned: boolean, activeRuns: number | null) => {
  if (!owned) {
    return 'Runs continue on the background server while Harness restarts.'
  }

  if (activeRuns === null) {
    return 'Restarting stops runs on the server started by this window. Choose Later to finish your work first.'
  }

  if (activeRuns === 0) {
    return 'No runs are active on the server started by this window.'
  }

  return `Restarting stops ${runs(activeRuns)} on the server started by this window. Choose Later to let them finish.`
}

const refuse = () =>
  Promise.reject(new Error('Desktop updates are only available to the workspace.'))

type UpdateWindow = {
  readonly window: BrowserWindow
  readonly smoke: boolean
  readonly owned: () => boolean
  readonly trusted: (url: string) => boolean
}

export const startUpdates = ({ window, smoke, owned, trusted }: UpdateWindow) => {
  configure()

  const contents = window.webContents
  const installs = installRecord(app.getPath('userData'), app.getVersion())

  const updates = stableUpdates(
    {
      find: async () => {
        const result = await autoUpdater.checkForUpdates()

        if (!result) {
          throw new Error('Updates are not available for this installation.')
        }

        if (!result.isUpdateAvailable) {
          return undefined
        }

        const { version, releaseNotes } = result.updateInfo

        return {
          version,
          releaseNotes: releaseNotesText(releaseNotes),
          releaseUrl: releaseUrl(version),
        }
      },
      download: async () => {
        await autoUpdater.downloadUpdate()
      },
      confirm: async (version, activeRuns) => {
        const ownsRuns = owned()
        const busy = ownsRuns && activeRuns !== null && activeRuns > 0

        const { response } = await dialog.showMessageBox(window, {
          type: busy ? 'warning' : 'info',
          message: `Restart to install Harness ${version}?`,
          detail: restartDetail(ownsRuns, activeRuns),
          buttons: ['Restart and Update', 'Later'],
          defaultId: busy ? 1 : 0,
          cancelId: 1,
        })

        return response === 0
      },
      install: (version) => {
        installs.record(version)

        autoUpdater.quitAndInstall()
      },
      report: (status) => {
        void dialog.showMessageBox(window, {
          type: status === 'current' ? 'info' : 'warning',
          message:
            status === 'current'
              ? 'Harness is up to date.'
              : 'Could not update Harness. Try again later.',
        })
      },
      publish: (state) => {
        if (!window.isDestroyed() && trusted(contents.getURL())) {
          contents.send(updateChannels.changed, state)
        }
      },
    },
    app.getVersion(),
    installs.takeNotApplied(),
  )

  const fromWorkspace = (event: IpcMainInvokeEvent) =>
    event.sender === contents &&
    event.senderFrame !== null &&
    event.senderFrame.parent === null &&
    trusted(event.senderFrame.url)

  ipcMain.handle(updateChannels.read, (event) =>
    fromWorkspace(event) ? updates.state() : refuse(),
  )

  ipcMain.handle(updateChannels.check, (event) =>
    fromWorkspace(event) ? updates.check('Window') : refuse(),
  )

  ipcMain.handle(updateChannels.install, (event, request: unknown) => {
    if (!fromWorkspace(event)) {
      return refuse()
    }

    return Option.match(decodeInstall(request), {
      onNone: () => 'Unavailable' as const,
      onSome: ({ version, activeRuns }) => updates.install(version, activeRuns),
    })
  })

  const failed = () => {
    if (updates.failed()) {
      installs.clear()
    }
  }

  const progress = ({ percent }: { readonly percent: number }) => updates.progress(percent)

  autoUpdater.on('error', failed)

  autoUpdater.on('download-progress', progress)

  const menu = Menu.getApplicationMenu() ?? new Menu()
  const help = menu.items.find((item) => item.role === 'help')?.submenu ?? new Menu()

  if (!menu.items.some((item) => item.submenu === help)) {
    menu.append(new MenuItem({ role: 'help', submenu: help }))
  }

  help.append(
    new MenuItem({ label: 'Check for Updates…', click: () => void updates.check('Menu') }),
  )

  Menu.setApplicationMenu(menu)

  const check = () => void updates.check('Automatic')
  const startup = smoke ? undefined : setTimeout(check, 15_000)
  const hourly = smoke ? undefined : setInterval(check, 3_600_000)

  if (!smoke) {
    powerMonitor.on('resume', check)
  }

  window.once('closed', () => {
    updates.close()

    clearTimeout(startup)

    clearInterval(hourly)

    powerMonitor.off('resume', check)

    autoUpdater.off('error', failed)

    autoUpdater.off('download-progress', progress)

    for (const channel of [updateChannels.read, updateChannels.check, updateChannels.install]) {
      ipcMain.removeHandler(channel)
    }
  })
}
