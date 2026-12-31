import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Record } from 'effect'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { fileName } from './workspace/file-mentions.ts'
import { groupDraftKey } from './workspace/new-chat-draft.ts'
import { confirmedThreads } from './workspace/new-chat-state.ts'
import { currentGroup } from './workspace/sidebar-groups.ts'
import { isLifecycleHidden } from './workspace/thread-summary.ts'

type Threads = ReadonlyArray<ThreadSummary>

type Drafts = AppModel['groupDrafts']

export const missingGroup = (workspace: WorkspaceResult, project: string, group: string) => {
  const threads = confirmedThreads(workspace)

  return threads !== undefined && !currentGroup(threads, project, group)
}

export const listedProjectName = (threads: Threads, project: string) =>
  threads.find((row) => row.project === project)?.projectName ?? fileName(project)

type GroupDraft = {
  readonly key: string
  readonly project: string
  readonly group: string
  readonly text: string
}

const recoveryRow = (
  h: H,
  { key, project, group, text }: GroupDraft,
  threads: Threads,
  name: string | undefined,
) => {
  const folder = listedProjectName(threads, project)
  const preview = text.trim().slice(0, 100) || 'Untitled draft'

  return h.li.key(key).children(
    h.button
      .class('draft-recovery-row')
      .attrs({ type: 'button', title: `${project} · ${name ?? group}` })
      .on('click', AppMessage.StartedChat({ project, group }))
      .children(
        icon(h, 'folder'),
        h.span.class('truncate').children(name === undefined ? folder : `${folder} · ${name}`),
        h.span.class('truncate').children(preview),
        h.span.children('Open draft'),
      ),
  )
}

const recoveryRows = (h: H, drafts: Drafts, threads: Threads, hidden: boolean) => {
  const active = threads.filter((row) => !isLifecycleHidden(row))

  return Record.toEntries(drafts).flatMap(([key, { draft }]) => {
    if (!draft?.project || !draft.group || currentGroup(active, draft.project, draft.group)) {
      return []
    }

    const { project, group, message } = draft
    const current = currentGroup(threads, project, group)

    return hidden === (current !== undefined)
      ? [recoveryRow(h, { key, project, group, text: message.text }, threads, current?.name)]
      : []
  })
}

const recoveryList = (h: H, drafts: Drafts, threads: Threads) => {
  const unavailable = recoveryRows(h, drafts, threads, false)
  const hidden = recoveryRows(h, drafts, threads, true)

  return unavailable.length + hidden.length > 0
    ? h.section
        .class('draft-recovery')
        .children(
          unavailable.length > 0 && [
            h.p.children('Drafts from unavailable groups'),
            h.ul.children(unavailable),
          ],
          hidden.length > 0 && [
            h.p.children('Drafts from groups without active threads'),
            h.ul.children(hidden),
          ],
        )
    : h.text('')
}

const recoveryActions = (h: H, entry: Drafts[string], project: string, group: string) => {
  const { revision, save } = entry
  const pending = save === 'Discarding'

  return h.div.class('draft-recovery').children(
    save === 'DiscardFailed' &&
      h.p.attr('role', 'alert').children('Could not discard the draft. Try again.'),
    save === 'NewerKept' &&
      h.p
        .attr('role', 'alert')
        .children('Another tab saved a newer version, so it was not discarded. Reload to open it.'),
    h.div.class('draft-recovery-actions').children(
      h.button
        .class(buttonClass({ variant: 'secondary' }))
        .attr('type', 'button')
        .on('click', AppMessage.StartedChat({}))
        .children('Back to New chat'),
      h.button
        .class(buttonClass({ variant: 'ghost' }))
        .attr('type', 'button')
        .disabled(pending)
        .on('click', AppMessage.DiscardedGroupDraft({ project, group, revision }))
        .children(pending ? 'Discarding…' : 'Discard draft'),
    ),
  )
}

export const groupDraftRecovery = (
  h: H,
  { chatProject, chatGroup, groupDrafts }: AppModel,
  workspace: WorkspaceResult,
) => {
  if (chatProject && chatGroup) {
    const entry = groupDrafts[groupDraftKey(chatProject, chatGroup)]

    return entry?.draft && missingGroup(workspace, chatProject, chatGroup)
      ? recoveryActions(h, entry, chatProject, chatGroup)
      : undefined
  }

  const threads = confirmedThreads(workspace)

  return threads && !Record.isEmptyRecord(groupDrafts)
    ? h.lazy(recoveryList, groupDrafts, threads)
    : undefined
}
