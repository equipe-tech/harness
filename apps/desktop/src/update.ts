import { app, dialog, Menu, MenuItem, powerMonitor } from 'electron'
import type { BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'

import { isStableUpgrade, stableUpdates } from './stable-update.ts'

const configure = () => {
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease = false

  autoUpdater.allowDowngrade = false

  const supported = autoUpdater.isUpdateSupported

  autoUpdater.isUpdateSupported = (info) =>
    isStableUpgrade(app.getVersion(), info.version) && supported(info)
}

export const startUpdates = (window: BrowserWindow, smoke: boolean) => {
  configure()

  const updates = stableUpdates({
    download: async () => {
      const result = await autoUpdater.checkForUpdates()

      if (!result) {
        throw new Error('Updates are not available for this installation.')
      }

      if (!result.isUpdateAvailable) {
        return undefined
      }

      await autoUpdater.downloadUpdate()

      return result.updateInfo.version
    },
    confirm: async (version) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'info',
        message: `Harness ${version} is ready to install.`,
        detail:
          'Restarting stops runs on a server started by this window. Choose Later to finish your work first, then use Help > Check for Updates.',
        buttons: ['Restart and Update', 'Later'],
        defaultId: 1,
        cancelId: 1,
      })

      return response === 0
    },
    install: () => autoUpdater.quitAndInstall(),
    report: (status) => {
      void dialog.showMessageBox(window, {
        type: status === 'current' ? 'info' : 'warning',
        message:
          status === 'current'
            ? 'Harness is up to date.'
            : 'Could not update Harness. Try again later.',
      })
    },
  })

  autoUpdater.on('error', updates.failed)

  const menu = Menu.getApplicationMenu() ?? new Menu()
  const help = menu.items.find((item) => item.role === 'help')?.submenu ?? new Menu()

  if (!menu.items.some((item) => item.submenu === help)) {
    menu.append(new MenuItem({ role: 'help', submenu: help }))
  }

  help.append(new MenuItem({ label: 'Check for Updates…', click: () => void updates.check(true) }))

  Menu.setApplicationMenu(menu)

  if (smoke) {
    return
  }

  const check = () => void updates.check(false)
  const startup = setTimeout(check, 15_000)
  const hourly = setInterval(check, 3_600_000)

  powerMonitor.on('resume', check)

  window.once('closed', () => {
    updates.close()

    clearTimeout(startup)

    clearInterval(hourly)

    powerMonitor.off('resume', check)
  })
}
