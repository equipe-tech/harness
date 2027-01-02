import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { describedHint, namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { projectAvatar } from '#components/ProjectAvatar'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { windowAlertKey } from '../../settings/window-toasts.ts'
import {
  environmentGlyph,
  environmentPreview,
  environmentState,
  needsUser,
  otherAttention,
  trustsEnvironment,
  previewThreads,
  preparationText,
} from '../environments.ts'
import type { EnvironmentEntry } from '../environments.ts'
import { sendIssueLabel } from '../send-issue.ts'
import { rowAge } from '../thread-row-time.ts'
import { environmentNotice } from './EnvironmentNotice.ts'
import { WorkspaceSidebar } from './Sidebar.ts'
import { panelButton } from './SidebarPanel.ts'

type Preview = ReturnType<typeof environmentPreview>

const newChatButton = (h: H, label: string, message: typeof AppMessage.Type) =>
  h.button
    .class('project-action', buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': label, ...describedHint('New chat') })
    .on('click', message)
    .children(icon(h, 'plus'))

export const headingContent = (h: H, entry: EnvironmentEntry) => {
  const state = environmentState(entry)

  return [
    icon(h, environmentGlyph(entry.id)),
    h.span.class('truncate').children(entry.name),
    state !== undefined && h.span.class('environment-state').children(state),
  ]
}

const attentionBadge = (h: H, count: number) =>
  count > 0 &&
  h.span
    .class(badgeClass({ size: 'sm', glyph: true }))
    .attrs({ role: 'img', 'aria-label': `${count} in Inbox` })
    .children(String(count))

const activeHeading = (h: H, entry: EnvironmentEntry) =>
  h.div
    .class('environment-heading')
    .attr('data-active', '')
    .children(
      h.h2
        .class('environment-name')
        .attrs({ 'aria-current': 'true', title: entry.name })
        .children(headingContent(h, entry)),
    )

const otherHeading = (h: H, entry: EnvironmentEntry, { attention }: Preview) =>
  h.div.class('environment-heading').children(
    h.h2.children(
      h.button
        .class('environment-name')
        .attrs({ type: 'button', title: entry.name })
        .on('click', AppMessage.ChoseEnvironment({ id: entry.id }))
        .children(headingContent(h, entry)),
    ),
    attentionBadge(h, attention.length),
    newChatButton(
      h,
      `New chat on ${entry.name}`,
      AppMessage.ChoseEnvironment({ id: entry.id, newChat: true }),
    ),
  )

export const preparationNotice = (h: H, { environments }: Pick<AppModel, 'environments'>) => {
  const preparing = environments?.preparing ?? null

  if (preparing === null) {
    return undefined
  }

  const { repository, reason } = preparing
  const text = preparationText(preparing)

  if (reason === undefined) {
    return h.div
      .class('environment-notice')
      .children(h.p.attr('role', 'status').children(h.span.class('working-text').children(text)))
  }

  return h.div.class('environment-notice').children(
    h.p.attr('role', 'alert').children(text),
    h.div.class('environment-actions').children(
      panelButton(h, 'Try again', AppMessage.PreparedRepository({ repository }), {
        variant: 'secondary',
      }),
      panelButton(h, 'Dismiss', AppMessage.DismissedPreparation()),
    ),
  )
}

const threadButton = (h: H, entry: EnvironmentEntry, thread: ThreadSummary, now: number | null) => {
  const age = rowAge(thread, now)

  const described = [
    entry.name,
    thread.projectName,
    entry.stale
      ? `${threadStatusLabel[thread.status]} at the last update`
      : threadStatusLabel[thread.status],
  ].join(', ')

  return h.li.key(thread.id).children(
    h.button
      .class('thread-row')
      .attrs({
        type: 'button',
        'data-status': thread.status,
        'aria-description': described,
        title: thread.title,
      })
      .on('click', AppMessage.ChoseEnvironment({ id: entry.id, thread: thread.id }))
      .children(
        threadStatus(h, thread.status),
        h.span.class('thread-title').children(thread.title),
        age !== null && h.span.class('row-age').children(age),
      ),
  )
}

export const unsentMessages = (h: H, entry: EnvironmentEntry) =>
  environmentPreview(entry).sends.map(({ key, title, target, ...issue }) =>
    h.div
      .key(key)
      .class('environment-notice')
      .children(
        h.p.children(
          sendIssueLabel({ ...issue, target }),
          title !== null && `: ${title || 'Untitled thread'}`,
        ),
        panelButton(
          h,
          'Open draft',
          AppMessage.OpenedAlert({ key: windowAlertKey(entry.id, key) }),
          {
            variant: 'secondary',
          },
        ),
      ),
  )

const environmentSection = (h: H, entry: EnvironmentEntry) =>
  h.section
    .key(`environment:${entry.id}`)
    .class('environment')
    .attrs({ 'aria-label': entry.name, 'data-stale': entry.stale ? '' : undefined })

const moreButton = (h: H, label: string, message: typeof AppMessage.Type) =>
  h.button.class('environment-more').attr('type', 'button').on('click', message).children(label)

const projectSection = (
  h: H,
  entry: EnvironmentEntry,
  { path, name, threads }: Preview['projects'][number],
  now: number | null,
) =>
  h.section
    .key(path)
    .children(
      h.div
        .class('environment-project')
        .children(
          projectAvatar(h, name),
          h.h3.class('truncate').attr('title', `${name} (${path})`).children(name),
          newChatButton(
            h,
            `New chat in ${name} on ${entry.name}`,
            AppMessage.ChoseEnvironment({ id: entry.id, project: path, newChat: true }),
          ),
        ),
      threads.length > 0 &&
        h.ul
          .attr('role', 'list')
          .children(threads.map((thread) => threadButton(h, entry, thread, now))),
    )

const remaining = ({ live, hiddenThreads, hiddenProjects }: Preview) => {
  if (hiddenThreads > 0) {
    return `Show all ${live.length} threads`
  }

  return hiddenProjects > 0 ? 'Show all projects' : undefined
}

const otherEnvironment = (h: H, entry: EnvironmentEntry, now: number | null) => {
  const preview = environmentPreview(entry)
  const more = remaining(preview)

  return environmentSection(h, entry).children(
    otherHeading(h, entry, preview),
    environmentNotice(h, entry),
    unsentMessages(h, entry),
    preview.projects.map((project) => projectSection(h, entry, project, now)),
    preview.projects.length === 0 &&
      entry.state === 'Online' &&
      h.p.class('search-empty').children('No projects yet.'),
    more !== undefined && moreButton(h, more, AppMessage.ChoseEnvironment({ id: entry.id })),
  )
}

const environmentInbox = (h: H, entry: EnvironmentEntry, now: number | null) => {
  const preview = environmentPreview(entry)
  const { attention } = preview

  return environmentSection(h, entry).children(
    otherHeading(h, entry, preview),
    unsentMessages(h, entry),
    attention.length > 0 &&
      h.ul
        .attr('role', 'list')
        .children(
          attention.slice(0, previewThreads).map((thread) => threadButton(h, entry, thread, now)),
        ),
    attention.length > previewThreads &&
      moreButton(h, `Show all ${attention.length}`, AppMessage.OpenedInbox()),
  )
}

export const environmentSections = (
  h: H,
  { environments, sidebarNow }: Pick<AppModel, 'environments' | 'sidebarNow'>,
  composing: boolean,
) => {
  if (environments === null) {
    return undefined
  }

  const { active, entries } = environments
  const at = entries.findIndex(({ id }) => id === active)
  const current = entries[at]
  const other = (entry: EnvironmentEntry) => h.lazy(otherEnvironment, entry, sidebarNow)

  return {
    before: entries.slice(0, Math.max(0, at)).map(other),
    active: current && [
      activeHeading(h, current),
      !composing && preparationNotice(h, { environments }),
    ],
    after: entries.slice(at + 1).map(other),
    inbox: entries
      .filter((entry) => entry.id !== active && needsUser(entry))
      .map((entry) => h.lazy(environmentInbox, entry, sidebarNow)),
    attention: otherAttention({ environments }).count,
    trusted: trustsEnvironment({ environments }),
  }
}

export const environmentSidebar = (
  h: H,
  state: Pick<AppModel, 'environments' | 'sidebarNow' | 'panelOpen'>,
  composing = false,
) => {
  const sections = environmentSections(h, state, composing)

  return (
    sections &&
    h.aside
      .ref(WorkspaceSidebar)
      .class(state.panelOpen ? 'sidebar sidebar-open' : 'sidebar')
      .attrs({
        id: 'workspace-sidebar',
        tabindex: '-1',
        'aria-label': 'Workspace',
        'data-environments': '',
      })
      .children(
        h.button
          .class('close-sidebar')
          .attrs({ type: 'button', ...namedHint('Close workspace sidebar') })
          .on('click', AppMessage.ClosedSidebar())
          .children(icon(h, 'close')),
        sections.before,
        sections.active,
        sections.after,
      )
  )
}
