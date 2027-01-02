import type { ThreadId } from '@harness/contracts/ids'
import { fileCitationLabel, terminalCitationLabel } from '@harness/contracts/source-citation'
import type { FileCitation, TerminalCitation } from '@harness/contracts/source-citation'
import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { showCitationDetails } from '../citation-details.ts'
import { ChipTarget } from '../message-draft.ts'
import { mentionChipClass } from './MentionChip.ts'
import { MessageFileLink } from './MessageFileLink.ts'

const previewRows = 2
const previewWidth = 1000

const filePreview = <M>(h: Html.H<M>, { text, startLine }: FileCitation) =>
  h.span
    .class('file-citation-lines')
    .attr('dir', 'ltr')
    .children(
      text.split('\n', previewRows).flatMap((line, index) => [
        h.span
          .class('file-citation-number')
          .attr('aria-hidden', 'true')
          .children(`${startLine + index}`),
        h.span.class('truncate').children(line.slice(0, previewWidth)),
      ]),
    )

export const fileCitationCard = <M>(
  h: Html.H<M>,
  key: string,
  thread: ThreadId,
  citation: FileCitation,
) =>
  h.span.class('citation-sent').children(
    MessageFileLink(h, {
      key,
      props: { thread, path: citation.path, line: citation.startLine, quoted: citation },
      slots: {
        label: h.span
          .class('file-citation')
          .children(
            h.span.class('file-citation-name truncate').children(fileCitationLabel(citation)),
            filePreview(h, citation),
          ),
      },
    }),
    citation.comment !== undefined &&
      h.span.class('citation-card-comment').attr('dir', 'auto').children(citation.comment),
  )

const ShowCitedOutput = Mount.make(
  'ShowCitedOutput',
  { args: { target: ChipTarget.cases.TerminalCitation } },
  (button: HTMLButtonElement, { target }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listening = new AbortController()

        button.addEventListener('click', () => showCitationDetails(button, target), {
          signal: listening.signal,
        })

        return listening
      }),
      (listening) => Effect.sync(() => listening.abort()),
    ).pipe(Effect.as(Component.noop)),
)

export const terminalCitationChip = <M>(h: Html.H<M>, citation: TerminalCitation) => {
  const label = terminalCitationLabel(citation)

  return h.button
    .class(mentionChipClass, 'terminal-citation')
    .attrs({
      type: 'button',
      'data-reference': 'tool',
      'aria-label': `View cited text: ${label}`,
      'aria-haspopup': 'dialog',
    })
    .onMount(ShowCitedOutput({ target: ChipTarget.TerminalCitation({ citation }) }))
    .children(icon(h, 'terminal'), h.span.children(label))
}
