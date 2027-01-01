import { Array, String as Str } from 'effect'
import type { Html } from 'effect/ui/html'

import { CopyButton } from './CopyButton.ts'

const quoteMark = '| '

const isQuoted = (line: string) => line.startsWith(quoteMark)

const proposalBlocks = (text: string) =>
  Array.groupWith(Str.split(text, '\n'), (left, right) => isQuoted(left) === isQuoted(right))

export const proposalText = <M>(h: Html.H<M>, key: string, text: string) =>
  h.div
    .key(key)
    .class('code-block')
    .children(
      h.div
        .class('code-block-header')
        .children(
          h.span,
          h.div
            .class('code-block-actions')
            .children(CopyButton(h, { key: 'copy', props: { text } })),
        ),
      h.div
        .class('code-block-code proposal-text')
        .children(
          proposalBlocks(text).map((lines) =>
            isQuoted(lines[0])
              ? h.blockquote.children(lines.map((line) => line.slice(quoteMark.length)).join('\n'))
              : h.p.children(lines.join('\n')),
          ),
        ),
    )
