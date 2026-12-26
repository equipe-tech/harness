import { schedule } from './startup-deadline.ts'

export const flushDraftsChannel = 'harness-drafts:flush'

type Request = (settle: (saved: boolean) => void) => () => void

export const draftFlush = (request: Request, scheduled = schedule) => {
  let pending: Promise<boolean> | undefined

  const attempt = async () => {
    const result = Promise.withResolvers<boolean>()
    const cancel = scheduled(() => result.resolve(false), 2000)
    let release: (() => void) | undefined

    try {
      release = request(result.resolve)

      return await result.promise
    } catch {
      return false
    } finally {
      cancel()

      release?.()
    }
  }

  return () => {
    pending ??= attempt().finally(() => {
      pending = undefined
    })

    return pending
  }
}
