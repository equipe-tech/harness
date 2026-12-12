import { Layer, Schema } from 'effect'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'

const queries = {
  defaults: { query: GetProjectDefaults, args: () => ({}) },
}

const ProjectSourcePreparationNoDeps = Html.component({
  name: 'ProjectSourcePreparation',
  model: Schema.Struct({}),
  message: Schema.Never,
  queries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.text(''),
})

export const ProjectSourcePreparation = ProjectSourcePreparationNoDeps.pipe(
  Component.provide(GetProjectDefaults.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
