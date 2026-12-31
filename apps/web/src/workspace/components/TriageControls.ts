import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint, namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { attentionShortcuts } from '../inbox.ts'
import type { AttentionStep } from '../inbox.ts'
import type { LifecycleAction } from '../lifecycle-actions.ts'
import { lifecycleChoices } from '../lifecycle-choices.ts'

type Triaged = {
  readonly thread: ThreadSummary
  readonly position: number
  readonly total: number
  readonly hold: string | null
}

type Actions<M> = {
  readonly stepped: (step: AttentionStep) => M
  readonly requested: (action: LifecycleAction) => M
}

const actions = [
  { action: 'Snooze', label: 'Snooze', glyph: 'history', variant: 'ghost' },
  { action: 'CompleteNext', label: 'Complete', glyph: 'check', variant: 'secondary' },
] as const

const steps = attentionShortcuts.filter(
  (shortcut) => shortcut.step === 'Previous' || shortcut.step === 'Next',
)

export const triageControls = <M>(
  h: Html.H<M>,
  { thread, position, total, hold }: Triaged,
  { stepped, requested }: Actions<M>,
) => {
  const allowed = new Set(lifecycleChoices([thread], true).map(({ value }) => value))

  return h.div
    .class('triage')
    .attrs({ role: 'group', 'aria-label': 'Inbox triage' })
    .children(
      actions.map(
        ({ action, label, glyph, variant }) =>
          allowed.has(action) &&
          h.button
            .key(action)
            .class(buttonClass({ variant, size: 'xs' }))
            .attrs({
              type: 'button',
              ...(hold === null
                ? namedHint(label)
                : { 'aria-label': label, ...describedHint(`${label}: ${hold}`) }),
            })
            .disabled(hold !== null)
            .on('click', requested(action))
            .children(icon(h, glyph), h.span.class('triage-label').children(label)),
      ),
      h.span.class('triage-position').children(`${position} of ${total}`),
      steps.map(({ step, key, label }) =>
        h.button
          .key(step)
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({
            type: 'button',
            'aria-label': label,
            'aria-keyshortcuts': `Alt+Shift+${key}`,
          })
          .disabled(total < 2)
          .on('click', stepped(step))
          .children(icon(h, step === 'Previous' ? 'chevronUp' : 'chevronDown')),
      ),
    )
}
