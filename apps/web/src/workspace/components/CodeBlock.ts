import { Effect, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { highlightCode } from '../code-highlight.ts'

export const CodeBlockMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SettledCopy: { copy: Schema.Number, copied: Schema.Boolean },
  ElapsedCopyNotice: { copy: Schema.Number },
})

export class CopyCode extends Command.Service<CopyCode>()('workspace/CopyCode', {
  args: { code: Schema.String, copy: Schema.Number },
  success: CodeBlockMessage,
}) {
  static readonly layer = this.toLayer(({ code, copy }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(code)).pipe(
      Effect.match({
        onSuccess: () => CodeBlockMessage.SettledCopy({ copy, copied: true }),
        onFailure: () => CodeBlockMessage.SettledCopy({ copy, copied: false }),
      }),
    ),
  )
}

const copyNotice = '1400 millis'

export const HideCopyNotice = Command.make(
  'workspace/HideCopyNotice',
  { args: { copy: Schema.Number } },
  ({ copy }) =>
    Effect.sleep(copyNotice).pipe(Effect.as(CodeBlockMessage.ElapsedCopyNotice({ copy }))),
)

const copyLabels = { Idle: 'Copy', Copied: 'Copied', Failed: 'Copy failed' } as const

export const CodeBlockNoDeps = Html.component({
  name: 'CodeBlock',
  props: Schema.Struct({ language: Schema.NullOr(Schema.String), code: Schema.String }),
  model: Schema.Struct({
    copy: Schema.Number,
    notice: Schema.Literals(['Idle', 'Copied', 'Failed']),
  }),
  message: CodeBlockMessage,
}).make({
  init: () => ({ copy: 0, notice: 'Idle' }),
  update: {
    ClickedCopy: ($) => {
      const copy = $.model.copy + 1

      return $.evolve({ copy, notice: 'Idle' }).run(CopyCode.make({ code: $.props.code, copy }))
    },
    SettledCopy: ($, { copy, copied }) =>
      copy === $.model.copy
        ? $.evolve({ notice: copied ? 'Copied' : 'Failed' }).run(HideCopyNotice.make({ copy }))
        : $.model,
    ElapsedCopyNotice: ($, { copy }) =>
      copy === $.model.copy ? $.evolve({ notice: 'Idle' }) : $.model,
  },
  view: (h, model) => {
    const { language, code } = h.props
    const lines = highlightCode(language ?? undefined, code.replace(/\n$/u, ''))

    return h.div.class('code-block').children(
      h.div.class('code-block-header').children(
        h.span.class('code-block-language').children(language ?? ''),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attrs({ type: 'button', 'aria-live': 'polite' })
          .on('click', CodeBlockMessage.ClickedCopy())
          .children(copyLabels[model.notice]),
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

export const CodeBlock = CodeBlockNoDeps.pipe(Component.provide(CopyCode.layer))
