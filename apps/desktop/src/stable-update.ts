import { Option, Schema, SemVer } from 'effect'

const parseVersion = Schema.decodeUnknownOption(Schema.SemVerFromString)

export const isStableUpgrade = (current: string, offered: string) => {
  const installed = parseVersion(current)
  const candidate = parseVersion(offered)

  return (
    Option.isSome(installed) &&
    Option.isSome(candidate) &&
    !SemVer.isPrerelease(candidate.value) &&
    !SemVer.hasBuild(candidate.value) &&
    SemVer.isGreaterThan(candidate.value, installed.value)
  )
}

type UpdateHost = {
  readonly download: () => Promise<string | undefined>
  readonly confirm: (version: string) => Promise<boolean>
  readonly install: () => void
  readonly report: (status: 'current' | 'failed') => void
}

export const stableUpdates = (host: UpdateHost) => {
  let ready: string | undefined
  let pending = false
  let installing = false
  let closed = false

  const offer = async (manual: boolean) => {
    ready ??= await host.download()

    if (closed) {
      return
    }

    if (ready) {
      if ((await host.confirm(ready)) && !closed) {
        installing = true

        host.install()
      }
    } else if (manual) {
      host.report('current')
    }
  }

  const check = async (manual: boolean) => {
    if (pending || installing || closed || (!manual && ready)) {
      return
    }

    pending = true

    try {
      await offer(manual)
    } catch {
      if (!closed && (manual || installing)) {
        host.report('failed')
      }

      installing = false
    } finally {
      pending = false
    }
  }

  return {
    check,
    failed: () => {
      if (installing && !closed) {
        installing = false

        host.report('failed')
      }
    },
    close: () => {
      closed = true
    },
  }
}
