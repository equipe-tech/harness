import { Schema } from 'effect'
import { Html } from 'effect/ui/html'

import { highlightCode } from '../code-highlight.ts'
import { CopyButton } from './CopyButton.ts'

export const CodeBlock = Html.component({
  name: 'CodeBlock',
  props: Schema.Struct({ language: Schema.NullOr(Schema.String), code: Schema.String }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { language, code } = h.props
    const lines = highlightCode(language ?? undefined, code.replace(/\n$/u, ''))

    return h.div.class('code-block').children(
      h.div
        .class('code-block-header')
        .children(
          h.span.class('code-block-language').children(language ?? ''),
          CopyButton(h, { key: 'copy', props: { text: code } }),
        ),
      h.pre
        .class('code-block-code')
        .attr('tabindex', '0')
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
