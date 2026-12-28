import { Record, Schema } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import type { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Toggle } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { codeLanguage, codeLines, codeSource } from '../code-colors.ts'
import type { ColoredCode } from '../code-colors.ts'
import { ColoredSources, HighlightCode } from '../code-highlight.ts'
import { overlappingCode } from '../colored-code.ts'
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
})

export const wrapReads = { wrapped: { provider: CodeWraps, optional: true } } as const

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
  HighlightedSource: { colored: ColoredSources },
})

const highlightInput = ({ language: name, code }: typeof CodeBlockProps.Type) => {
  const language = codeLanguage(name) ?? null
  const source = code.replace(/\n$/u, '')

  return { language, sources: [language === null ? source : codeSource(source)] }
}

const highlightedCode = <M>(h: Html.H<M>, source: string, colored: ColoredCode | undefined) =>
  h.code.children(
    codeLines(source, colored).flatMap((line, index) => [
      index > 0 && '\n',
      ...line.map(({ text, syntax }) =>
        syntax === undefined ? text : h.span.class(syntax).children(text),
      ),
    ]),
  )

export const CodeBlock = Html.component({
  name: 'CodeBlock',
  props: CodeBlockProps,
  reads: wrapReads,
  model: Schema.Struct({ wrapLines: Schema.Boolean, colored: ColoredSources }),
  message: CodeBlockMessage,
}).make({
  init: ($) => {
    const { language, sources } = highlightInput($.props)

    return {
      wrapLines: false,
      colored:
        language === null
          ? []
          : sources.flatMap((source) => overlappingCode(language, source) ?? []),
    }
  },
  update: {
    HighlightedSource: ($, { colored }) =>
      colored[0] === $.model.colored[0] ? $.model : $.evolve({ colored }),
    ToggledLineWrap: ($, { pressed }) => {
      const { block } = $.props

      if (block === undefined || $.reads.wrapped === undefined) {
        return $.evolve({ wrapLines: pressed })
      }

      return $.send(CodeWraps, changedWrap(block, $.props, pressed))
    },
  },
  view: (h, model) => {
    const { language, code } = h.props
    const input = highlightInput(h.props)
    const [source = ''] = input.sources
    const colored = model.colored.find((known) => known.language === input.language)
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
        wrap.pre
          .onMount(
            HighlightCode(input).pipe(
              Mount.map((result) => CodeBlockMessage.HighlightedSource({ colored: result })),
            ),
          )
          .children(h.lazy(highlightedCode, source, colored)),
      )
  },
})
