import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { modelLabel } from '../model-menu.ts'
import type { ModelSettings } from '../model-settings.ts'
import type { StartingChat } from '../starting-chat.ts'
import { startingConversation } from '../workspace-notice.ts'
import { composerFrame, composerRow, replyPlaceholder, sendButton } from './Composer.ts'
import { placeContext } from './ComposerContext.ts'
import type { ChatPlace } from './ComposerContext.ts'
import { InsetTimeline } from './InsetTimeline.ts'
import { threadSetup } from './ThreadSetup.ts'

type ChatFacts = ChatPlace &
  Pick<ThreadSummary, 'provider'> &
  Partial<Pick<ModelSettings, 'model' | 'thinking' | 'speed'>>

const factsModel = <M>(h: Html.H<M>, { provider, model, thinking, speed }: ChatFacts) =>
  model === undefined || thinking === undefined || speed === undefined
    ? undefined
    : modelLabel(h, { provider, model, thinking, speed })

export const disabledComposer = <M, R = never>(
  h: Html.H<M>,
  facts: ChatFacts,
  status?: View.Content<M, R>,
) =>
  composerFrame(h, {
    above: h.div.class('composer-pills'),
    status,
    label: 'Reply',
    drawer: undefined,
    live: false,
    disabled: true,
    notice: undefined,
    submit: undefined,
    raised: [
      composerRow(
        h,
        undefined,
        h.div.class('message-field').attrs({
          role: 'textbox',
          'aria-label': 'Message draft',
          'aria-placeholder': replyPlaceholder,
          'aria-disabled': 'true',
          'data-empty': '',
        }),
        [sendButton(h, { sending: false, disabled: true })],
      ),
    ],
    context: placeContext(h, facts, factsModel(h, facts)),
  })
    .key('chat-area')
    .onMount(InsetTimeline({ pending: null }))

export const startingChatView = <M>(
  h: Html.H<M>,
  text: string,
  { request, ...facts }: StartingChat,
) => [
  startingConversation(h, text, threadSetup(h, request.checkout, undefined)),
  disabledComposer(h, { ...request, ...facts }),
]
