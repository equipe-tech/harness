import { ThreadId } from '@harness/contracts/ids'
import { ProviderName } from '@harness/contracts/provider-account'
import { SideChatAccess } from '@harness/contracts/side-chat'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { ThreadDraft } from './thread-draft.ts'

export const SideStart = Schema.Struct({
  parent: ThreadId,
  access: SideChatAccess,
  ...ThreadSettings.fields,
  account: Schema.optionalKey(Schema.NonEmptyString),
  provider: ProviderName,
  imageInput: Schema.Boolean,
  project: Schema.String,
  projectName: Schema.String,
  started: Schema.optionalKey(Schema.Literal(true)),
  gone: Schema.optionalKey(Schema.Literal(true)),
})

export type SideStart = typeof SideStart.Type

export const newSideStart = ({
  id,
  model,
  thinking,
  speed,
  account,
  provider,
  imageInput,
  project,
  projectName,
}: ThreadDetail): SideStart => ({
  parent: id,
  access: 'ReadOnly',
  model,
  thinking,
  speed,
  ...(account && { account }),
  provider,
  imageInput: imageInput === true,
  project,
  projectName,
})

export const unsentSide = (side: SideStart | null) =>
  side !== null && side.started !== true ? side : undefined

export const startedSide = (side: SideStart | null): SideStart | null =>
  side && { ...side, started: true }

export const editableSide = ({ side, sending }: Pick<ThreadDraft, 'side' | 'sending'>) =>
  unsentSide(side) !== undefined && !sending

export const discardableSide = (draft: Pick<ThreadDraft, 'side' | 'sending'>) =>
  editableSide(draft) || draft.side?.gone === true

const noEntries: ThreadDetail['timeline'] = []

export const pendingSideChat = (id: ThreadId, side: SideStart): ThreadDetail => {
  const { parent, access, started: _started, gone: _gone, ...settings } = side

  return {
    ...settings,
    id,
    title: 'New side chat',
    status: 'Idle',
    lastActivityAt: null,
    coordinator: parent,
    sideChat: { access },
    sequence: 0,
    runStartedAt: null,
    timeline: noEntries,
  }
}
