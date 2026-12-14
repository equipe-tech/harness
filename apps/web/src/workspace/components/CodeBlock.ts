import { Record, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Toggle } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { highlightCode } from '../code-highlight.ts'
import { CopyButton } from './CopyButton.ts'

const WrappedCode = Schema.Struct({ language: Schema.NullOr(Schema.String), code: Schema.String })
const WrappedBlocks = Schema.Record(Schema.String, WrappedCode)

const CodeWrapsMessage = UiSchema.TaggedEnum({
  ChangedWrap: { block: Schema.String, choice: Schema.NullOr(WrappedCode) },
})

export const CodeWraps = Html.component({
  name: 'CodeWraps',
  model: Schema.Struct({ blocks: WrappedBlocks }),
  message: CodeWrapsMessage,
  shares: { schema: WrappedBlocks, value: ({ model }) => model.blocks, receives: ['ChangedWrap'] },
}).make({
  init: () => ({ blocks: {} }),
  update: {
    ChangedWrap: ($, { block, choice }) =>
      $.evolve({
        blocks: (blocks) =>
          choice === null ? Record.remove(blocks, block) : { ...blocks, [block]: choice },
      }),
  },
  parts: () => ({}),
})

const CodeBlockMessage = UiSchema.TaggedEnum({
  ToggledLineWrap: { pressed: Schema.Boolean },
})

export const CodeBlock = Html.component({
  name: 'CodeBlock',
  props: Schema.Struct({ ...WrappedCode.fields, block: Schema.optionalKey(Schema.String) }),
  reads: { wrapped: { owner: CodeWraps, optional: true } },
  model: Schema.Struct({ wrapLines: Schema.Boolean }),
  message: CodeBlockMessage,
}).make({
  init: () => ({ wrapLines: false }),
  update: {
    ToggledLineWrap: ($, { pressed }) => {
      const { block, language, code } = $.props

      if (block === undefined || $.reads.wrapped === undefined) {
        return $.evolve({ wrapLines: pressed })
      }

      const choice = pressed ? { language, code: code.replace(/\n$/u, '') } : null

      return $.send(CodeWraps, CodeWrapsMessage.ChangedWrap({ block, choice }))
    },
  },
  view: (h, model) => {
    const { language, code, block } = h.props
    const choice = block === undefined ? undefined : h.reads.wrapped?.[block]

    const wrapLines =
      choice === undefined
        ? model.wrapLines
        : choice.language === language && code.startsWith(choice.code)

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
