import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Toggle } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { highlightCode } from '../code-highlight.ts'
import { CopyButton } from './CopyButton.ts'

const CodeBlockMessage = UiSchema.TaggedEnum({
  ToggledLineWrap: { pressed: Schema.Boolean },
})

export const CodeBlock = Html.component({
  name: 'CodeBlock',
  props: Schema.Struct({ language: Schema.NullOr(Schema.String), code: Schema.String }),
  model: Schema.Struct({ wrapLines: Schema.Boolean }),
  message: CodeBlockMessage,
}).make({
  init: () => ({ wrapLines: false }),
  update: {
    ToggledLineWrap: ($, { pressed }) => $.evolve({ wrapLines: pressed }),
  },
  view: (h, { wrapLines }) => {
    const { language, code } = h.props
    const lines = highlightCode(language ?? undefined, code.replace(/\n$/u, ''))

    return h.div.class('code-block').children(
      h.div.class('code-block-header').children(
        h.span.class('code-block-language truncate').children(language ?? ''),
        h.div.class('code-block-actions').children(
          Toggle(h, {
            props: { pressed: wrapLines },
            onToggle: CodeBlockMessage.ToggledLineWrap,
          })
            .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
            .attrs({ 'aria-label': 'Wrap lines', title: 'Wrap lines' })
            .children(icon(h, 'wrapLines')),
          CopyButton(h, { key: 'copy', props: { text: code } }),
        ),
      ),
      h.pre
        .class('code-block-code')
        .attrs({ tabindex: '0', 'data-wrap': wrapLines ? '' : undefined })
        .children(
          h.code.children(
            lines.flatMap((line, index) => [
              index > 0 && '\n',
              ...line.map(({ text, syntax }) =>
                syntax === undefined ? text : h.span.class(syntax).children(text),
              ),
            ]),
          ),
        ),
    )
  },
})
