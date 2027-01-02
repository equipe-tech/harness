import { InputId } from '@harness/contracts/ids'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { groupDraftKey, NewChatDraft } from './new-chat-draft.ts'

export const FanoutStart = Schema.Struct({ request: CreateThread, name: Schema.String })

const Outcome = Schema.Union([
  Schema.Literals(['Starting', 'Started']),
  WorkspaceError.fields.reason,
])

const ModelFanoutRun = Schema.Struct({
  id: InputId,
  draft: NewChatDraft,
  starts: Schema.Array(Schema.Struct({ ...FanoutStart.fields, outcome: Outcome })),
  restored: Schema.Boolean,
})

export type ModelFanoutRun = typeof ModelFanoutRun.Type

export const fanoutMessages = {
  SubmittedFanout: {
    start: Schema.Natural,
    draft: NewChatDraft,
    starts: Schema.Array(FanoutStart),
  },
  SettledFanoutStart: { id: InputId, inputId: InputId, outcome: Outcome },
  RestoredFanout: { id: InputId },
  DiscardedFanout: { id: InputId },
}

export const fanoutFields = {
  fanouts: Schema.Array(ModelFanoutRun),
  announcesFanouts: Schema.Boolean,
}

export const initialFanouts = { fanouts: [], announcesFanouts: false }

export const fanoutAlertPrefix = 'fanout:'

export const fanoutKey = ({ draft: { project, group } }: Pick<ModelFanoutRun, 'draft'>) =>
  project !== null && group !== undefined ? groupDraftKey(project, group) : undefined

export const isStarting = ({ starts }: ModelFanoutRun) =>
  starts.some(({ outcome }) => outcome === 'Starting')

export const failedStarts = ({ starts }: ModelFanoutRun) =>
  starts.flatMap(({ name, request, outcome }) =>
    outcome === 'Starting' || outcome === 'Started' ? [] : [{ name, request, reason: outcome }],
  )

export const unsentDraft = ({ draft, starts }: ModelFanoutRun): NewChatDraft | null => {
  const submitted = starts.flatMap(({ request, outcome }) =>
    outcome === 'Started' ? [] : [request],
  )

  const models = (draft.fanout?.models ?? []).filter((settings) =>
    submitted.some(({ model }) => model === settings.model),
  )

  const settings = models.find(({ model }) => model === draft.settings?.model) ?? models[0]

  return settings === undefined ? null : { ...draft, settings, fanout: { models, submitted } }
}

export const storedFanoutDraft = (fanouts: ReadonlyArray<ModelFanoutRun>, key?: string) => {
  const run = fanouts.findLast((entry) => !entry.restored && fanoutKey(entry) === key)

  return run === undefined ? null : unsentDraft(run)
}

export const holdsFanout = ({ starts }: ModelFanoutRun, draft: NewChatDraft | null | undefined) =>
  draft?.fanout?.submitted.some(({ inputId }) =>
    starts.some(({ request }) => request.inputId === inputId),
  ) === true
