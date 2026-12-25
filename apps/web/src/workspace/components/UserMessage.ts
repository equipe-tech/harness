import type { ThreadId } from '@harness/contracts/ids'
import { MentionTarget } from '@harness/contracts/mention'
import type { ThreadSummary, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon, providerIcon } from '#components/Icon'

import { fileName } from '../file-mentions.ts'
import { isGitHubUrl } from '../github-links.ts'
import type { messageLinkParts } from '../message-links.ts'
import { userMessageParts } from '../user-message-parts.ts'
import { CopyButton } from './CopyButton.ts'
import { externalLink } from './ExternalLink.ts'
import { GitHubLink } from './GitHubLink.ts'
import { mentionChip } from './MentionChip.ts'
import type { mentionParts } from './MentionChip.ts'
import { messageTime } from './MessageTime.ts'
import { SentImageMention, SentImages } from './SentImages.ts'

type Message = Extract<TimelineEntry, { _tag: 'Message' }>

type Workers = ReadonlyArray<ThreadSummary>

const workerIcon = <M>(h: Html.H<M>, workers: Workers, id: ThreadId) => {
  const worker = workers.find((candidate) => candidate.id === id)

  return worker === undefined ? icon(h, 'delegate') : providerIcon(h, worker.provider)
}

const linkView = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  key: string,
  part: Exclude<ReturnType<typeof messageLinkParts>[number], string>,
) => {
  if (part._tag === 'Url' && !isGitHubUrl(part.url)) {
    return externalLink(h, part.url, part.url)
  }

  return GitHubLink(h, {
    key,
    props:
      part._tag === 'Url'
        ? {
            thread,
            text: part.url,
            source: { _tag: 'Url', url: part.url },
          }
        : {
            thread,
            text: part.label,
            source: { _tag: 'Reference', reference: part.reference },
          },
  })
}

type MentionPart = Exclude<ReturnType<typeof mentionParts>[number], string>

const mentionView = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  workers: Workers,
  entry: Message,
  part: MentionPart,
) =>
  MentionTarget.match(part.mention.target, {
    Image: ({ attachmentId }) =>
      SentImageMention(h, {
        key: `mention-${thread}-${entry.sequence}-${part.mention.start}`,
        props: { thread, attachmentId, label: part.label },
      }),
    File: ({ path }) => mentionChip(h, icon(h, 'fileCode'), fileName(path), path),
    Worker: ({ thread: worker }) =>
      mentionChip(h, workerIcon(h, workers, worker), part.label.slice(1)),
    Skill: ({ name }) => mentionChip(h, icon(h, 'package'), name),
  })

const fullPromptLength = 480
const previewLength = 320
const previewLines = 6

const previewEnd = (text: string) => {
  const breaks = [...text.slice(0, fullPromptLength).matchAll(/\r\n?|[\n\u2028\u2029]/gu)]

  if (text.length <= fullPromptLength && breaks.length <= previewLines) {
    return undefined
  }

  const end = Math.min(previewLength, breaks[previewLines - 1]?.index ?? previewLength)

  return (text.codePointAt(end - 1) ?? 0) > 0xff_ff ? end - 1 : end
}

function* visibleParts(entry: Message, limit: number | undefined) {
  const parts = userMessageParts(entry.text, entry.mentions ?? [])

  if (limit === undefined) {
    yield* parts

    return
  }

  let remaining = limit

  for (const part of parts) {
    const text = typeof part === 'string' ? part : 'label' in part ? part.label : part.url

    if (text.length > remaining && (typeof part === 'string' || !('mention' in part))) {
      yield text.slice(0, remaining).trimEnd()

      break
    }

    yield part

    remaining -= text.length

    if (remaining <= 0) {
      break
    }
  }

  yield '…'
}

const userText = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  workers: Workers,
  entry: Message,
  end?: number,
) =>
  Array.from(visibleParts(entry, end), (part, index) => {
    if (typeof part === 'string') {
      return part
    }

    return 'mention' in part
      ? mentionView(h, thread, workers, entry, part)
      : linkView(h, thread, `${thread}-${entry.sequence}-link-${index}`, part)
  })

const ExpandedPrompts = Schema.Record(Schema.String, Schema.Boolean)

const PromptFoldsMessage = UiSchema.TaggedEnum({
  ToggledPrompt: { sequence: Schema.Natural, expanded: Schema.Boolean },
})

export const PromptFolds = Html.component({
  name: 'PromptFolds',
  model: Schema.Struct({ expanded: ExpandedPrompts }),
  message: PromptFoldsMessage,
  shares: {
    schema: ExpandedPrompts,
    value: ({ model }) => model.expanded,
    receives: ['ToggledPrompt'],
  },
}).make({
  init: () => ({ expanded: {} }),
  update: {
    ToggledPrompt: ($, { sequence, expanded }) =>
      $.evolve({ expanded: (choices) => ({ ...choices, [sequence]: expanded }) }),
  },
  parts: () => ({}),
})

const PromptFoldMessage = UiSchema.TaggedEnum({ ClickedFold: {} })

const PromptFoldProps = Schema.Struct({ sequence: Schema.Natural, open: Schema.Boolean })

const isExpanded = (
  choices: typeof ExpandedPrompts.Type,
  { sequence, open }: typeof PromptFoldProps.Type,
) => choices[sequence] ?? open

export const PromptFold = Html.component({
  name: 'PromptFold',
  props: PromptFoldProps,
  model: Schema.Struct({}),
  reads: { expanded: { owner: PromptFolds } },
  message: PromptFoldMessage,
}).make({
  init: () => ({}),
  update: {
    ClickedFold: ($) =>
      $.send(
        PromptFolds,
        PromptFoldsMessage.ToggledPrompt({
          sequence: $.props.sequence,
          expanded: !isExpanded($.reads.expanded, $.props),
        }),
      ),
  },
  parts: (p) => {
    const expanded = isExpanded(p.reads.expanded, p.props)

    return {
      expanded,
      id: p.id('prompt'),
      toggle: p.part('button', (button) =>
        button
          .class('prompt-fold')
          .attrs({
            type: 'button',
            'aria-controls': p.id('prompt'),
            'aria-expanded': `${expanded}`,
          })
          .on('click', PromptFoldMessage.ClickedFold()),
      ),
    }
  },
})

type Disclosure<M> = {
  readonly id: string
  readonly end: number | undefined
  readonly toggle: View.Input<M>
}

export const userMessage = <M>(
  h: Html.H<M>,
  entry: Message,
  thread: ThreadId,
  workers: Workers,
  sentAt: number | null,
  sendsAt?: number | null,
) => {
  const { text, sequence, attachments = [] } = entry
  const queued = sendsAt !== undefined
  const hasText = text.trim().length > 0
  const hasBubble = attachments.length === 0 || hasText || Boolean(entry.mentions?.length)
  const limit = hasText ? previewEnd(text) : undefined

  const actions = (toggle?: View.Input<M>) =>
    (hasText || sentAt !== null || queued) &&
    h.div.class('message-actions user-message-actions').children(
      toggle,
      queued
        ? h.span
            .class('message-queued')
            .children(...(sendsAt === null ? ['Queued'] : ['Sends at ', messageTime(h, sendsAt)]))
        : sentAt !== null && messageTime(h, sentAt),
      hasText &&
        CopyButton(h, {
          key: `copy-${thread}-${sequence}`,
          props: { text, label: 'Copy prompt' },
        }),
    )

  const render = (fold?: Disclosure<M>) => {
    const bubble =
      hasBubble &&
      h.p
        .class('message message-user')
        .attrs({ id: fold?.id, 'aria-label': attachments.length === 0 ? entry.role : undefined })
        .children(userText(h, thread, workers, entry, fold?.end))

    const body =
      attachments.length === 0
        ? bubble
        : h.div
            .class('message-sent')
            .attrs({ role: 'group', 'aria-label': entry.role })
            .children(
              SentImages(h, {
                key: `sent-images-${thread}-${sequence}`,
                props: { thread, attachments },
              }),
              bubble,
            )

    return h.div
      .key(String(sequence))
      .class('user-message')
      .attrs({ 'data-queued': queued ? '' : undefined, 'data-entry': String(sequence) })
      .children(body, actions(fold?.toggle))
  }

  if (limit === undefined) {
    return render()
  }

  return PromptFold(h, {
    key: `prompt-${thread}-${sequence}`,
    props: { sequence, open: false },
    view: ({ expanded, id, toggle }) =>
      render({
        id,
        end: expanded ? undefined : limit,
        toggle: toggle(h.button)
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .children(expanded ? 'Show less' : 'Show more'),
      }),
  })
}
