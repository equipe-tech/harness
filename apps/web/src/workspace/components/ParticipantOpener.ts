import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

export const ParticipantOpener = Html.ref('ParticipantOpener', 'button')

type Opener<M> = {
  readonly count: number
  readonly status: 'Waiting' | 'Running' | undefined
  readonly shown: boolean
  readonly toggle: () => M
}

export const participantOpener = <M>(h: Html.H<M>, { count, status, shown, toggle }: Opener<M>) => {
  const state = status === undefined ? '' : `, ${threadStatusLabel[status].toLowerCase()}`

  return h.button
    .ref(ParticipantOpener)
    .class('participant-opener', buttonClass({ variant: 'ghost', iconOnly: count === 0 }))
    .attrs({
      type: 'button',
      ...namedHint(count === 0 ? 'Add participant' : `Participants, ${count}${state}`),
      'aria-expanded': `${shown}`,
    })
    .on('click', toggle)
    .children(
      status ? threadStatus(h, status) : icon(h, 'users'),
      count > 0 && h.span.class('participant-count').children(String(count)),
    )
}

export const originLink = <M>(
  h: Html.H<M>,
  { title, open }: { readonly title: string; readonly open: M },
) =>
  h.button
    .class('participant-origin', buttonClass({ variant: 'ghost', size: 'xs' }))
    .attrs({ type: 'button', ...namedHint(`Back to ${title}`) })
    .on('click', open)
    .children(icon(h, 'chevronLeft'), h.span.class('truncate').children(title))
