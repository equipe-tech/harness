import type { ThreadId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { Html } from 'effect/ui/html'

import { messageMarkdown } from './MessageMarkdown.ts'

type Option = Question['options'][number]

export const visualPreview = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  answered?: (text: string) => M,
) =>
  h.div
    .key(scope)
    .class('option-preview')
    .children(messageMarkdown(h, thread, scope, text, scope, 'Thread', undefined, answered))

export const optionPreview = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  { label, preview }: Option,
) => {
  const key = `${scope}-${label}`

  return preview === undefined
    ? h.div.key(key).class('option-preview option-preview-none').children('No preview')
    : visualPreview(h, thread, key, preview)
}

export const optionPreviews = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  { options }: Question,
  shown: Option | undefined,
) =>
  h.div
    .key(scope)
    .class('option-previews')
    .children(
      options.map((option) =>
        optionPreview(h, thread, scope, option).attr('inert', option === shown ? undefined : ''),
      ),
    )
