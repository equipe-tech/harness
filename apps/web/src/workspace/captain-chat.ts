import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Struct } from 'effect'
import type { Html } from 'effect/ui/html'

import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'

import { AppointCaptain } from './captain-commands.ts'
import { CaptainWorkEvents, CaptainWorkList } from './components/CaptainWorkList.ts'
import type { NewChatDraft, SubmittedChat } from './new-chat-draft.ts'
import { confirmedThreads, groupTarget, NewChatMessage, retriedCreate } from './new-chat-state.ts'
import type { NewChatLoaded, NewChatModel } from './new-chat-state.ts'
import { hasOpenWork, knownWork, projectCaptains } from './project-captain.ts'
import type { CaptainWorkResult } from './project-captain.ts'
import type { WorkspaceResult } from './workspace-connection.ts'

type H = Html.H<typeof NewChatMessage.Type>

const captainTarget = (
  { captain }: Pick<NewChatModel, 'captain'>,
  project: string | undefined,
  workspace: WorkspaceResult,
) => {
  if (captain === null || project === undefined) {
    return undefined
  }

  const threads = confirmedThreads(workspace)

  return threads === undefined
    ? { issue: 'Waiting for the workspace to confirm the captain.', current: undefined }
    : { issue: undefined, current: projectCaptains(threads).get(project) }
}

export const chatTarget = (
  model: NewChatModel,
  project: string | undefined,
  { workspace, newChat }: Pick<NewChatLoaded, 'newChat'> & { readonly workspace: WorkspaceResult },
) => {
  const group = groupTarget(model, project, workspace, newChat.waiting)
  const captain = captainTarget(model, project, workspace)

  return {
    group: group?.target,
    captain: captain?.current,
    issue: group?.issue ?? captain?.issue,
  }
}

export const endedRefusal = (
  model: NewChatModel,
  captain: ThreadSummary | undefined,
  work: CaptainWorkResult,
): NewChatModel =>
  model.error === 'CaptainHasWork' && (captain === undefined || knownWork(work)?.length === 0)
    ? { ...model, error: null }
    : model

const unedited = (submitted: SubmittedChat, request: SubmittedChat) => {
  const { model, thinking, speed, account } = submitted

  const repeated = {
    ...Struct.omit(request, ['account']),
    model,
    thinking,
    speed,
    ...(account !== undefined && { account }),
  }

  return retriedCreate(submitted, repeated) === submitted
}

type PreparedChat = {
  readonly input: SubmittedChat
  readonly held?: Partial<Pick<NewChatModel, 'captain' | 'error'>>
}

export const preparedChat = (
  { captain, submitted }: NewChatModel,
  request: SubmittedChat,
  current: ThreadId | undefined,
  work: CaptainWorkResult,
): PreparedChat => {
  if (captain === null) {
    return { input: request }
  }

  if (submitted !== null && unedited(submitted, request)) {
    return { input: submitted }
  }

  if (captain.replaces !== current) {
    const binding = current === undefined ? {} : { replaces: current }

    return { input: request, held: { captain: binding, error: 'CaptainChanged' } }
  }

  return hasOpenWork(work)
    ? { input: request, held: { error: 'CaptainHasWork' } }
    : { input: { ...request, ...captain } }
}

const unanswered = new Set<WorkspaceError['reason']>([
  'Unavailable',
  'Unauthorized',
  'Busy',
  'ReadOnly',
  'ServerOutdated',
])

export const refusedDraft = (
  draft: NewChatDraft,
  reason: WorkspaceError['reason'],
): NewChatDraft => ({
  ...draft,
  failure: reason,
  ...(!unanswered.has(reason) && { submitted: null }),
})

export const appointCaptain = (submission: SubmittedChat) =>
  AppointCaptain.make(Struct.omit(submission, ['checkout', 'group', 'background']))

export const captainMarker = (h: H) =>
  h.button
    .class('selector captain-marker')
    .attrs({ type: 'button', ...namedHint('Remove captain') })
    .onMount(ReturnFocus({ container: '.composer-area', target: '[role="textbox"]' }))
    .on('click', NewChatMessage.RemovedCaptain())
    .children(icon(h, 'delegate'), h.span.class('truncate').children('Captain'), icon(h, 'close'))

export const captainReplacement = (h: H, captain: ThreadSummary) => {
  const { id, title } = captain

  return h.section
    .key(`captain-${id}`)
    .class('captain-replacement')
    .attr('aria-label', 'Current captain')
    .children(
      h.p.children(
        'Replaces ',
        h.button
          .class('captain-link')
          .attrs({ type: 'button', title })
          .on('click', NewChatMessage.PickedThread({ id }))
          .children(title),
      ),
      CaptainWorkList(h, {
        key: id,
        props: { id, live: true },
        onEmit: CaptainWorkEvents.match({
          OpenedThread: ({ id: thread }) => NewChatMessage.PickedThread({ id: thread }),
        }),
      }),
    )
}
