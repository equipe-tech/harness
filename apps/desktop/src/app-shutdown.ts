import { schedule, startupDeadline } from './startup-deadline.ts'

type DesktopApp = {
  readonly stopServer: (updating: boolean, failed: boolean) => Promise<boolean | undefined>
  readonly incomplete: () => boolean
  readonly showErrorBox: (title: string, content: string) => void
  readonly exit: (code: number) => void
  readonly quit: () => void
}

export const appShutdown = (app: DesktopApp, scheduled = schedule) => {
  let closing = false

  const shutdown = async (failure: boolean) => {
    if (closing) {
      return
    }

    closing = true

    const updating = deadline.updating()

    deadline.end()

    const clean = await app.stopServer(updating, failure)

    if (failure || clean === false || app.incomplete()) {
      app.showErrorBox(
        'Harness',
        'Could not open the local workspace. Check the server and restart Harness.',
      )

      app.exit(1)

      return
    }

    app.quit()
  }

  const deadline = startupDeadline(() => void shutdown(true), scheduled)

  return { deadline, shutdown, isClosing: () => closing }
}
