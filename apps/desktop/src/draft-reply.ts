import { draftFlushTimeout } from './draft-flush.ts'
import { schedule } from './startup-deadline.ts'

type Reply = {
  readonly postMessage: (saved: boolean | null) => void
  readonly close: () => void
}

export const draftReply = (flush?: () => Promise<boolean>, scheduled = schedule) => {
  let waiting: Reply | undefined
  let cancel: (() => void) | undefined
  let saving = false

  const release = () => {
    cancel?.()

    waiting?.close()

    waiting = undefined
  }

  const save = async (write: () => Promise<boolean>) => {
    saving = true

    try {
      const saved = await write()

      waiting?.postMessage(saved === true)
    } catch {
      waiting?.postMessage(false)
    } finally {
      saving = false

      release()
    }
  }

  return (port: Reply) => {
    release()

    if (!flush) {
      port.postMessage(null)

      port.close()

      return
    }

    waiting = port

    cancel = scheduled(release, draftFlushTimeout)

    if (!saving) {
      void save(flush)
    }
  }
}
