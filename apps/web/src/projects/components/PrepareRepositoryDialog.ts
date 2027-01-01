import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { dialogButton, projectDialog } from '../project-dialog.ts'
import { repositoryReference } from '../repository-search.ts'

const PrepareRepositoryMessage = UiSchema.TaggedEnum({
  EditedRepository: { text: Schema.String },
  SubmittedRepository: {},
  RequestedClose: {},
})

const PrepareRepositoryEvents = UiSchema.TaggedEnum({
  Prepared: { repository: Schema.NonEmptyString },
  Closed: {},
})

export const PrepareRepositoryDialog = Html.component({
  name: 'PrepareRepositoryDialog',
  props: Schema.Struct({ destination: Schema.String }),
  model: Schema.Struct({ text: Schema.String, invalid: Schema.Boolean }),
  message: PrepareRepositoryMessage,
  events: PrepareRepositoryEvents,
}).make({
  init: () => ({ text: '', invalid: false }),
  update: {
    EditedRepository: ($, { text }) => $.evolve({ text, invalid: false }),
    SubmittedRepository: ($) => {
      const repository = repositoryReference($.model.text)

      return repository === undefined
        ? $.evolve({ invalid: true })
        : $.emit(PrepareRepositoryEvents.Prepared({ repository }))
    },
    RequestedClose: ($) => $.emit(PrepareRepositoryEvents.Closed()),
  },
  view: (h, { text, invalid }) =>
    projectDialog(h, {
      key: 'prepare-repository',
      title: `Prepare repository on ${h.props.destination}`,
      closed: PrepareRepositoryMessage.RequestedClose(),
      body: [
        h.label
          .class('path-field')
          .attr('aria-invalid', invalid ? 'true' : undefined)
          .children(
            icon(h, 'repository'),
            h.input
              .class('path-input')
              .attrs({
                'aria-label': 'GitHub repository',
                'aria-invalid': invalid ? 'true' : undefined,
                placeholder: 'owner/name',
                spellcheck: 'false',
                autocomplete: 'off',
              })
              .value(text)
              .on('input', ({ value }) =>
                PrepareRepositoryMessage.EditedRepository({ text: value }),
              )
              .on(
                'keydown',
                ({ key, composing }) =>
                  key === 'Enter' && !composing
                    ? PrepareRepositoryMessage.SubmittedRepository()
                    : undefined,
                { preventDefault: true },
              ),
          ),
      ],
      status: invalid
        ? { text: 'Enter a GitHub repository as owner/name.', alert: true }
        : undefined,
      actions: [
        dialogButton(h, 'ghost', 'Cancel', PrepareRepositoryMessage.RequestedClose()),
        dialogButton(
          h,
          'primary',
          'Prepare',
          PrepareRepositoryMessage.SubmittedRepository(),
          text.trim() === '',
        ),
      ],
    }),
})
