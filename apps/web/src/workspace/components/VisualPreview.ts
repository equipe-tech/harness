import type { ThreadId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { Html } from 'effect/ui/html'

import { messageMarkdown } from './MessageMarkdown.ts'
import type { Origin } from './MessageMarkdown.ts'

type Option = Question['options'][number]

export const visualPreview = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  answered?: (text: string) => M,
  origin: Origin = 'Thread',
) =>
  h.div
    .key(scope)
    .class('option-preview')
    .children(messageMarkdown(h, thread, scope, text, scope, origin, undefined, answered))

export const optionPreview = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  { label, preview }: Option,
  origin?: Origin,
) => {
  const key = `${scope}-${label}`

  return preview === undefined
    ? h.div.key(key).class('option-preview option-preview-none').children('No preview')
    : visualPreview(h, thread, key, preview, undefined, origin)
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
        option === shown
          ? optionPreview(h, thread, scope, option)
          : optionPreview(h, thread, scope, option, 'HiddenPreview').attr('inert', ''),
      ),
    )
