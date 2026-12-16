import type {
  DesktopUpdateInstallResult,
  DesktopUpdateState,
} from '@harness/contracts/desktop-update'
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

type Offer = {
  readonly version: string
  readonly releaseNotes: string | null
  readonly releaseUrl: string | null
}

export type UpdateWorkspace = { readonly owned: boolean }

type UpdateHost = {
  readonly workspace: () => UpdateWorkspace | undefined
  readonly find: () => Promise<Offer | undefined>
  readonly download: () => Promise<void>
  readonly confirm: (
    version: string,
    activeRuns: number | null,
    workspace: UpdateWorkspace,
  ) => Promise<boolean>
  readonly install: (version: string) => void
  readonly report: (status: 'current' | 'failed') => void
  readonly publish: (state: DesktopUpdateState) => void
}

type CheckOrigin = 'Automatic' | 'Menu' | 'Window'

type InstallResult = typeof DesktopUpdateInstallResult.Type

export const stableUpdates = (
  host: UpdateHost,
  currentVersion: string,
  notApplied: string | null,
) => {
  let state: DesktopUpdateState = {
    currentVersion,
    status: 'Idle',
    version: null,
    percent: null,
    releaseNotes: null,
    releaseUrl: null,
    failure: null,
    notApplied,
  }

  let inflight: Promise<boolean> | undefined
  let confirming = false
  let installing = false
  let closed = false

  const set = (next: Partial<DesktopUpdateState>) => {
    state = { ...state, ...next }

    if (!closed) {
      host.publish(state)
    }
  }

  const failed = () => {
    if (!installing || closed) {
      return false
    }

    installing = false

    set({ status: 'Ready', failure: 'Install' })

    host.report('failed')

    return true
  }

  const readyVersion = () =>
    state.status === 'Ready' && !confirming && !installing && !closed ? state.version : null

  const offer = async (activeRuns: number | null): Promise<InstallResult> => {
    const version = readyVersion()
    const workspace = host.workspace()

    if (version === null || !workspace) {
      return 'Unavailable'
    }

    const { owned } = workspace

    confirming = true

    try {
      const accepted = await host.confirm(version, activeRuns, workspace)

      if (
        !accepted ||
        closed ||
        state.version !== version ||
        host.workspace() !== workspace ||
        workspace.owned !== owned
      ) {
        return 'Cancelled'
      }
    } finally {
      confirming = false
    }

    installing = true

    set({ failure: null, notApplied: null })

    try {
      host.install(version)
    } catch {
      failed()

      return 'Failed'
    }

    return 'Installing'
  }

  const fetch = async (origin: CheckOrigin) => {
    const previous = state

    set({ status: 'Checking', failure: null })

    let found: Offer | undefined

    try {
      found = await host.find()
    } catch {
      if (origin === 'Automatic') {
        set(previous)
      } else {
        set({ status: 'Failed', failure: 'Check' })
      }

      return false
    }

    if (!found) {
      set({ status: 'Current', version: null, percent: null, releaseNotes: null, releaseUrl: null })

      return true
    }

    set({ status: 'Downloading', percent: null, ...found })

    try {
      await host.download()
    } catch {
      set({ status: 'Failed', failure: 'Download', percent: null })

      return false
    }

    set({ status: 'Ready', percent: null })

    return true
  }

  const current = () => state

  const refresh = (origin: CheckOrigin) => {
    inflight ??= fetch(origin).finally(() => {
      inflight = undefined
    })

    return inflight
  }

  const answerMenu = async (fetched: boolean | undefined) => {
    if (closed) {
      return
    }

    if (current().status === 'Ready') {
      await offer(null)
    } else if (fetched !== undefined) {
      host.report(fetched ? 'current' : 'failed')
    }
  }

  const check = async (origin: CheckOrigin) => {
    if (installing || closed) {
      return
    }

    const fetched = current().status === 'Ready' ? undefined : await refresh(origin)

    if (origin === 'Menu') {
      await answerMenu(fetched)
    }
  }

  return {
    state: current,
    check,
    install: (version: string, activeRuns: number | null) =>
      version === state.version ? offer(activeRuns) : Promise.resolve<InstallResult>('Unavailable'),
    progress: (percent: number) => {
      const rounded = Math.min(100, Math.max(0, Math.floor(percent)))

      if (state.status === 'Downloading' && rounded !== state.percent) {
        set({ percent: rounded })
      }
    },
    failed,
    close: () => {
      closed = true
    },
  }
}
