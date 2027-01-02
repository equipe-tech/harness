import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { InputId } from './ids.ts'
import { inputContent, SubmitThreadInput } from './thread-input.ts'
import { WorkspaceError } from './workspace-error.ts'

export const ReplacedInput = Schema.Struct({ inputId: InputId, latest: InputId })

export type ReplacedInput = typeof ReplacedInput.Type

const { id, inputId, text, attachmentIds, mentions } = SubmitThreadInput.fields

export const EditThreadInput = Schema.Struct({
  id,
  inputId,
  text,
  attachmentIds,
  mentions,
  replaces: ReplacedInput,
}).check(inputContent)

export type EditThreadInput = typeof EditThreadInput.Type

export const threadInputRpcs = [
  Rpc.make('SubmitThreadInput', {
    payload: SubmitThreadInput,
    success: InputId,
    error: WorkspaceError,
  }),
  Rpc.make('EditThreadInput', {
    payload: EditThreadInput,
    success: InputId,
    error: WorkspaceError,
  }),
] as const
