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
      quote: Schema.optionalKey(Schema.String),
    },
  },
  ({ parent, asked, quote }) =>
    Effect.sync(() =>
      AppMessage.StartedSideChat({
        parent,
        id: ThreadId.make(crypto.randomUUID()),
        ...(quote !== undefined && { quote }),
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

export const requestedSideChat = AppDef.update('RequestedSideChat', ($, { parent, quote }) =>
  $.combine(namedSideChat({ parent, asked: false, ...(quote !== undefined && { quote }) })),
)
