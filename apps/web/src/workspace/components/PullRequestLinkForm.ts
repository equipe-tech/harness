import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { fieldKeys, inputClass } from '#components/Input'

import { LinkField } from '../pull-request-link-field.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'

export const ReturnLinkFocus = Mount.make('ReturnLinkFocus', {}, (input: HTMLInputElement) =>
  Effect.acquireRelease(Effect.succeed(Component.noop), () =>
    Effect.sync(() => {
      if (input.ownerDocument.activeElement === input) {
        const section = input.closest('.pull-request-section')

        const target =
          section?.querySelector<HTMLElement>('.pull-request-link-open') ??
          section?.querySelector<HTMLElement>('.pull-request-menu-trigger')

        target?.focus({ preventScroll: true })
      }
    }),
  ),
)

export const linkOpener = <M>(
  h: Html.H<M>,
  { link }: PullRequestView,
  actions: PullRequestActions<M>,
) =>
  h.button
    .key('link-open')
    .class(
      `pull-request-link-open ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`,
    )
    .attrs({
      type: 'button',
      'aria-expanded': `${link !== null}`,
      'aria-label': 'Link another pull request',
      title: 'Link another pull request',
    })
    .on('click', actions.openedLink)
    .children(icon(h, 'plus'))

export const firstLinkOpener = <M>(
  h: Html.H<M>,
  { link }: PullRequestView,
  actions: PullRequestActions<M>,
) =>
  h.button
    .key('link-open')
    .class(`pull-request-link-open ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
    .attrs({ type: 'button', 'aria-expanded': `${link !== null}` })
    .on('click', actions.openedLink)
    .children('Link pull request')

export const linkForm = <M>(
  h: Html.H<M>,
  { link: form }: PullRequestView,
  actions: PullRequestActions<M>,
) => {
  if (form === null) {
    return undefined
  }

  const sending = form.submission !== null

  return h.div
    .key('link')
    .class('pull-request-link-form')
    .children(
      h.input
        .ref(LinkField)
        .class(inputClass({ size: 'sm' }))
        .attrs({
          'aria-label': 'Pull request to link',
          'aria-invalid': form.error === null ? undefined : 'true',
          placeholder: '#123, owner/repo#123 or URL',
          spellcheck: 'false',
          autocomplete: 'off',
          readonly: sending ? 'true' : undefined,
        })
        .onMount(ReturnLinkFocus({}))
        .value(form.text)
        .on('input', ({ value }) => actions.editedLink(value))
        .on('keydown', fieldKeys(actions.submittedLink, actions.cancelledLink), {
          preventDefault: true,
        }),
      h.button
        .class(buttonClass({ variant: 'secondary' }))
        .attrs({ type: 'button', 'aria-busy': `${sending}` })
        .disabled(sending)
        .on('click', actions.submittedLink)
        .children(sending ? 'Linking…' : 'Link'),
      form.error !== null &&
        h.p.class('environment-alert').attr('role', 'alert').children(form.error),
    )
}
