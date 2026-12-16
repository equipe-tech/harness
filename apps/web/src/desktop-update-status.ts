import type { DesktopUpdateState } from '@harness/contracts/desktop-update'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import type { DesktopUpdate } from './desktop-updates.ts'

export const UpdateAction = UiSchema.TaggedEnum({
  Install: { version: Schema.String },
  Check: {},
  Open: {},
})

export type UpdateAction = typeof UpdateAction.Type

type UpdatePill = {
  readonly label: string
  readonly description: string
  readonly action: UpdateAction | null
  readonly percent: number | null
}

type UpdateButton = { readonly label: string; readonly action: UpdateAction | null }

type UpdateStatus = { readonly line: string; readonly button: UpdateButton | null }

const progress = (percent: number | null) =>
  percent === null ? null : Math.min(100, Math.max(0, Math.round(percent)))

const named = (version: string | null) => (version === null ? 'Harness' : `Harness ${version}`)

const retriesInstall = ({ failure, notApplied, version }: DesktopUpdateState) =>
  failure === 'Install' || (notApplied !== null && notApplied === version)

const pendingPill = ({ state, pending }: DesktopUpdate): UpdatePill | null => {
  switch (pending) {
    case 'Install':
      return {
        label: 'Confirming…',
        description: `Confirm the restart to install ${named(state.version)}`,
        action: null,
        percent: null,
      }
    case 'Restart':
      return {
        label: 'Restarting…',
        description: `Restarting to install ${named(state.version)}`,
        action: null,
        percent: null,
      }
    case 'Check':
      return {
        label: 'Checking…',
        description: 'Checking for updates',
        action: null,
        percent: null,
      }
    case null:
      return null
  }
}

const downloadingPill = (state: DesktopUpdateState): UpdatePill => {
  const percent = progress(state.percent)

  return {
    label: percent === null ? 'Updating…' : `Updating ${percent}%`,
    description: `Downloading ${named(state.version)}${percent === null ? '' : `, ${percent}%`}. Open update settings`,
    action: UpdateAction.Open(),
    percent,
  }
}

const readyPill = (state: DesktopUpdateState, version: string): UpdatePill =>
  retriesInstall(state)
    ? {
        label: 'Retry install',
        description: `Harness ${version} did not install. Retry install`,
        action: UpdateAction.Install({ version }),
        percent: null,
      }
    : {
        label: 'Restart to update',
        description: `Harness ${version} is ready. Restart to update`,
        action: UpdateAction.Install({ version }),
        percent: null,
      }

const notAppliedPill = (state: DesktopUpdateState, notApplied: string): UpdatePill => ({
  label: 'Update did not install',
  description: `Harness ${notApplied} did not install. Check for updates`,
  action: state.status === 'Checking' ? null : UpdateAction.Check(),
  percent: null,
})

export const updatePill = (update: DesktopUpdate): UpdatePill | null => {
  const { state } = update

  if (state.status === 'Ready' && state.version !== null) {
    return pendingPill(update) ?? readyPill(state, state.version)
  }

  if (update.pending !== null) {
    return pendingPill(update)
  }

  if (state.status === 'Downloading') {
    return downloadingPill(state)
  }

  if (state.status === 'Failed') {
    return {
      label: 'Retry update',
      description: `Update ${state.failure === 'Download' ? 'download' : 'check'} failed. Retry`,
      action: UpdateAction.Check(),
      percent: null,
    }
  }

  return state.notApplied === null ? null : notAppliedPill(state, state.notApplied)
}

const checkButton: UpdateButton = { label: 'Check for updates', action: UpdateAction.Check() }

const readyStatus = (state: DesktopUpdateState): UpdateStatus => {
  const { version } = state

  if (version === null) {
    return { line: 'An update is ready.', button: null }
  }

  return retriesInstall(state)
    ? {
        line: `Harness ${version} did not install.`,
        button: { label: 'Retry install', action: UpdateAction.Install({ version }) },
      }
    : {
        line: `Harness ${version} is ready to install.`,
        button: { label: 'Restart to update', action: UpdateAction.Install({ version }) },
      }
}

const stateStatus = (state: DesktopUpdateState): UpdateStatus => {
  switch (state.status) {
    case 'Idle':
      return { line: 'Harness checks for updates automatically.', button: checkButton }
    case 'Checking':
      return { line: 'Checking for updates…', button: { label: 'Checking…', action: null } }
    case 'Current':
      return { line: 'Harness is up to date.', button: checkButton }
    case 'Downloading':
      return { line: `Downloading ${named(state.version)}…`, button: null }
    case 'Ready':
      return readyStatus(state)
    case 'Failed':
      return {
        line:
          state.failure === 'Download'
            ? `Could not download ${named(state.version)}.`
            : 'Could not check for updates.',
        button: { label: 'Retry', action: UpdateAction.Check() },
      }
  }
}

export const updateStatus = (update: DesktopUpdate): UpdateStatus => {
  switch (update.pending) {
    case 'Install':
      return {
        line: `Confirm the restart to install ${named(update.state.version)}.`,
        button: { label: 'Confirming…', action: null },
      }
    case 'Restart':
      return {
        line: `Restarting to install ${named(update.state.version)}…`,
        button: { label: 'Restarting…', action: null },
      }
    case 'Check':
      return { line: 'Checking for updates…', button: { label: 'Checking…', action: null } }
    case null:
      return stateStatus(update.state)
  }
}

export const updateProgress = ({ status, percent }: DesktopUpdateState) =>
  status === 'Downloading' ? (progress(percent) ?? 0) : null

type ReleaseNoteBlock =
  | { readonly kind: 'Paragraph'; readonly text: string }
  | { readonly kind: 'List'; readonly items: ReadonlyArray<string> }

const bullet = /^\s*[-*•]\s+/

const appendLine = (blocks: ReadonlyArray<ReleaseNoteBlock>, line: string) => {
  const last = blocks.at(-1)
  const rest = blocks.slice(0, -1)

  if (bullet.test(line)) {
    const item = line.replace(bullet, '')

    return last?.kind === 'List'
      ? [...rest, { kind: 'List', items: [...last.items, item] } as const]
      : [...blocks, { kind: 'List', items: [item] } as const]
  }

  return last?.kind === 'Paragraph'
    ? [...rest, { kind: 'Paragraph', text: `${last.text} ${line}` } as const]
    : [...blocks, { kind: 'Paragraph', text: line } as const]
}

export const releaseNoteBlocks = (notes: string) =>
  notes.split(/\r?\n\s*\r?\n/).flatMap((section) =>
    section
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .reduce<ReadonlyArray<ReleaseNoteBlock>>(appendLine, []),
  )

const readyKey = (version: string) => `update:ready:${version}`

export const isUpdateToast = (key: string) => key.startsWith('update:')

type UpdateNotice = {
  readonly key: string
  readonly title: string
  readonly description?: string
  readonly type: 'update' | 'update-warning'
}

const readyNotice = (version: string): UpdateNotice => ({
  key: readyKey(version),
  title: `Harness ${version} is ready`,
  type: 'update',
})

const failedNotice = (version: string): UpdateNotice => ({
  key: `update:not-applied:${version}`,
  title: `Harness ${version} did not install.`,
  description: 'Open Updates to try again.',
  type: 'update-warning',
})

const freshNotices = ({ status, version, notApplied }: DesktopUpdateState) => {
  const failed = notApplied === null ? [] : [failedNotice(notApplied)]

  if (status !== 'Ready' || version === null) {
    return { notices: failed, quiet: [] }
  }

  return version === notApplied
    ? { notices: failed, quiet: [readyKey(version)] }
    : { notices: [...failed, readyNotice(version)], quiet: [] }
}

export const updateNotices = (state: DesktopUpdateState, announced: ReadonlyArray<string>) => {
  const { notices, quiet } = freshNotices(state)
  const shown = notices.filter(({ key }) => !announced.includes(key))
  const keys = [...shown.map(({ key }) => key), ...quiet].filter((key) => !announced.includes(key))

  return { notices: shown, announced: [...announced, ...keys] }
}

export const staleUpdateToasts = (previous: DesktopUpdateState | null, next: DesktopUpdateState) =>
  previous?.status === 'Ready' &&
  previous.version !== null &&
  !(next.status === 'Ready' && next.version === previous.version)
    ? [readyKey(previous.version)]
    : []

export const pendingAfter = (pending: DesktopUpdate['pending'], state: DesktopUpdateState) => {
  switch (pending) {
    case 'Check':
      return state.status === 'Idle' || state.status === 'Checking' ? pending : null
    case 'Install':
    case 'Restart':
      return state.status === 'Ready' && state.failure !== 'Install' ? pending : null
    case null:
      return null
  }
}

export const toastAction = (key: string, update: DesktopUpdate | null) =>
  update?.state.status === 'Ready' &&
  update.state.version !== null &&
  key === readyKey(update.state.version)
    ? UpdateAction.Install({ version: update.state.version })
    : UpdateAction.Open()
