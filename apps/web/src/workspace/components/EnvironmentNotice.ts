import { icon } from '#components/Icon'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import {
  disconnectedEnvironment,
  environmentGlyph,
  environmentIssue,
  environmentState,
  lastUpdate,
  localEnvironment,
} from '../environments.ts'
import type { EnvironmentEntry } from '../environments.ts'
import { CopyButton } from './CopyButton.ts'
import { panelButton } from './SidebarPanel.ts'

type Scope = Pick<AppModel, 'environments'>

const renewCommand = (h: H, command: string | undefined, key = 'renew') =>
  command !== undefined &&
  h.div
    .class('environment-command')
    .children(
      h.code.attr('title', command).children(command),
      CopyButton(h, { key, props: { text: command, label: 'Copy renew command' } }),
    )

const retryButton = (h: H, id: string, retry: string | undefined) =>
  retry !== undefined &&
  panelButton(h, retry, AppMessage.ConnectedEnvironment({ id }), { variant: 'secondary' })

const sentences = (...parts: ReadonlyArray<string | false | undefined>) =>
  parts.filter(Boolean).join(' ')

export const environmentNotice = (h: H, entry: EnvironmentEntry) => {
  const { cause, command, retry } = environmentIssue(entry)
  const text = sentences(cause, entry.stale && lastUpdate)

  return (
    text !== '' &&
    h.div
      .class('environment-notice')
      .children(
        h.p.attr('role', 'status').children(text),
        renewCommand(h, command, `renew-${entry.id}`),
        retryButton(h, entry.id, retry),
      )
  )
}

const noticeBody = (h: H, entry: EnvironmentEntry, summary: string, key?: string) => {
  const { cause, command } = environmentIssue(entry)

  return h.div
    .class('environment-body')
    .children(
      h.p
        .class('environment-title')
        .children(
          icon(h, environmentGlyph(entry.id)),
          h.strong.class('truncate').attr('title', entry.name).children(entry.name),
          h.span
            .class('environment-state')
            .attr('role', 'status')
            .children(environmentState(entry)),
        ),
      summary !== '' && h.p.class('environment-summary').children(summary),
      cause !== undefined && h.p.children(cause),
      renewCommand(h, command, key),
    )
}

const noticeActions = (h: H, scope: Scope, entry: EnvironmentEntry, starts = false) => {
  const local = localEnvironment(scope)

  return h.div
    .class('environment-actions')
    .children(
      retryButton(h, entry.id, environmentIssue(entry).retry),
      starts && panelButton(h, 'New chat', AppMessage.StartedChat({})),
      local && panelButton(h, `Go to ${local.name}`, AppMessage.ChoseEnvironment({ id: local.id })),
    )
}

export const environmentBanner = (h: H, scope: Scope, composing = false, key?: string) => {
  const entry = disconnectedEnvironment(scope)

  return (
    entry &&
    h.section
      .key('environment-banner')
      .class('environment-banner')
      .attr('aria-label', entry.name)
      .children(
        noticeBody(
          h,
          entry,
          sentences(entry.stale && lastUpdate, composing && 'You can write, but not send.'),
          key,
        ),
        noticeActions(h, scope, entry),
      )
  )
}

export const environmentStatus = (h: H, scope: Scope) => {
  const entry = disconnectedEnvironment(scope)

  return (
    entry &&
    h.section
      .class('environment-status')
      .attr('aria-label', entry.name)
      .children(noticeBody(h, entry, ''), noticeActions(h, scope, entry, true))
  )
}
