import { AssistantCitation } from '@harness/contracts/assistant-citation'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'

const NameSideChat = Command.make(
  'workspace/NameSideChat',
  {
    args: {
      parent: ThreadId,
      asked: Schema.Boolean,
      citation: Schema.optionalKey(AssistantCitation),
    },
  },
  ({ parent, asked, citation }) =>
    Effect.sync(() =>
      AppMessage.StartedSideChat({
        parent,
        id: ThreadId.make(crypto.randomUUID()),
        ...(citation !== undefined && { citation }),
        ...(asked && { asked: InputId.make(crypto.randomUUID()) }),
      }),
    ),
)

export const namedSideChat = (request: Parameters<typeof NameSideChat.make>[0]) =>
  AppDef.update(($) =>
    $.model.sideChats.opening === null
      ? $.evolve({ sideChats: (state) => ({ ...state, opening: request.parent }) }).run(
          NameSideChat.make(request),
        )
      : $.model,
  )

export const requestedSideChat = AppDef.update('RequestedSideChat', ($, { parent, citation }) =>
  $.combine(namedSideChat({ parent, asked: false, ...(citation && { citation }) })),
)
