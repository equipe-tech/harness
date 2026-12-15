import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetNewChat } from '../../queries/GetNewChat.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { messageTime } from './MessageTime.ts'

const ModelContinuedNoDeps = Html.component({
  name: 'ModelContinued',
  props: Schema.Struct({ model: Schema.NonEmptyString, at: Schema.Number }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: { choices: { query: GetNewChat, args: () => ({}) } },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { model, at } = h.props
    const { choices } = h.queries

    const name =
      (AsyncResult.isSuccess(choices) &&
        choices.value.models.find(({ id }) => id === model)?.name) ||
      model

    return h.span.children(`Continued with ${name} at `, messageTime(h, at))
  },
})

export const ModelContinued = ModelContinuedNoDeps.pipe(
  Component.provide(GetNewChat.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
