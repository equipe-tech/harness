import { Record, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import type { Component } from 'effect/ui'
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

const CodeBlockProps = Schema.Struct({
  ...WrappedCode.fields,
  block: Schema.optionalKey(Schema.String),
  streaming: Schema.optionalKey(Schema.Boolean),
})

export const wrapReads = { wrapped: { owner: CodeWraps, optional: true } } as const

export const changedWrap = (
  block: string,
  { language, code }: typeof WrappedCode.Type,
  pressed: boolean,
) =>
  CodeWrapsMessage.ChangedWrap({
    block,
    choice: pressed ? { language, code: code.replace(/\n$/u, '') } : null,
  })

const wrapLanguage = (language: string | null) =>
  language?.toLowerCase() === 'mermaid' ? 'mermaid' : language

export const codeWrap = <M>(
  h: Html.H<M> & { readonly reads: Component.SharedValues<typeof wrapReads> },
  { language, code, block }: typeof CodeBlockProps.Type,
  local: boolean,
  onToggle: (event: { readonly pressed: boolean }) => M,
) => {
  const choice = block === undefined ? undefined : h.reads.wrapped?.[block]

  const pressed =
    choice === undefined
      ? local
      : wrapLanguage(choice.language) === wrapLanguage(language) && code.startsWith(choice.code)

  return {
    toggle: Toggle(h, { props: { pressed }, onToggle })
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({ 'aria-label': 'Wrap lines', title: 'Wrap lines' })
      .children(icon(h, 'wrapLines')),
    pre: h.pre
      .class('code-block-code')
      .attrs({ tabindex: '0', 'data-wrap': pressed ? '' : undefined }),
  }
}

const CodeBlockMessage = UiSchema.TaggedEnum({
  ToggledLineWrap: { pressed: Schema.Boolean },
})

const highlightedCode = <M>(
  h: Html.H<M>,
  language: string | null,
  code: string,
  streaming: boolean,
) => {
  const lines = highlightCode(language ?? undefined, code.replace(/\n$/u, ''), streaming)

  return h.code.children(
    lines.flatMap((line, index) => [
      index > 0 && '\n',
      ...line.map(({ text, syntax }) =>
        syntax === undefined ? text : h.span.class(syntax).children(text),
      ),
    ]),
  )
}

export const CodeBlock = Html.component({
  name: 'CodeBlock',
  props: CodeBlockProps,
  reads: wrapReads,
  model: Schema.Struct({ wrapLines: Schema.Boolean }),
  message: CodeBlockMessage,
}).make({
  init: () => ({ wrapLines: false }),
  update: {
    ToggledLineWrap: ($, { pressed }) => {
      const { block } = $.props

      if (block === undefined || $.reads.wrapped === undefined) {
        return $.evolve({ wrapLines: pressed })
      }

      return $.send(CodeWraps, changedWrap(block, $.props, pressed))
    },
  },
  view: (h, model) => {
    const { language, code, streaming } = h.props
    const wrap = codeWrap(h, h.props, model.wrapLines, CodeBlockMessage.ToggledLineWrap)

    return h.div
      .class('code-block')
      .children(
        h.div
          .class('code-block-header')
          .children(
            h.span.class('code-block-language truncate').children(language ?? ''),
            h.div
              .class('code-block-actions')
              .children(wrap.toggle, CopyButton(h, { key: 'copy', props: { text: code } })),
          ),
        wrap.pre.children(h.lazy(highlightedCode, language, code, streaming === true)),
      )
  },
})
