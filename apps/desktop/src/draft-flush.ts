import { schedule } from './startup-deadline.ts'

export const flushDraftsChannel = 'harness-drafts:flush'

export const draftFlushTimeout = 2000

type Request = (settle: (saved: boolean | null) => void) => () => void

export const draftFlush = (request: Request, scheduled = schedule) => {
  let pending: Promise<boolean | null> | undefined

  const attempt = async () => {
    const result = Promise.withResolvers<boolean | null>()
    const cancel = scheduled(() => result.resolve(false), draftFlushTimeout)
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
