import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { fieldKeys, FocusField } from '#components/Input'

import type { InlineRename } from '../inline-rename.ts'

type InlineRenameField<M> = {
  readonly label: string
  readonly limit: number
  readonly leading: View.Children<M, never>
  readonly rename: InlineRename
}

type InlineRenameActions<M> = {
  readonly edited: (name: string) => M
  readonly submitted: M
  readonly cancelled: M
}

const renameFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'NotFound':
      return 'This item no longer exists.'
    default:
      return 'Could not rename. Try again.'
  }
}

export const inlineRenameField = <M>(
  h: Html.H<M>,
  field: InlineRenameField<M>,
  actions: InlineRenameActions<M>,
) => {
  const { rename } = field

  return h.div.class('inline-rename').children(
    h.div.class('inline-rename-row').children(
      ...field.leading,
      h.input
        .class('inline-rename-input')
        .attrs({
          'aria-label': field.label,
          maxlength: String(field.limit),
          spellcheck: 'false',
          autocomplete: 'off',
          'aria-invalid': rename.error === null ? undefined : 'true',
        })
        .onMount(FocusField())
        .value(rename.draft)
        .disabled(rename.saving)
        .on('input', ({ value }) => actions.edited(value))
        .on('blur', actions.submitted)
        .on('keydown', fieldKeys(actions.submitted, actions.cancelled), { preventDefault: true }),
    ),
    rename.error !== null &&
      h.p
        .class('inline-rename-error')
        .attr('role', 'alert')
        .children(renameFailureText(rename.error)),
  )
}
