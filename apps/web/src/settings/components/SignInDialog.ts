import { ProviderName } from '@harness/contracts/provider-account'
import { Schema } from 'effect'
import type { Html } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

export const SignInPrompt = Schema.Struct({
  provider: ProviderName,
  url: Schema.NullOr(Schema.String),
  code: Schema.NullOr(Schema.String),
  failed: Schema.Boolean,
})

export type SignInPrompt = typeof SignInPrompt.Type

type SignInDialog<M> = {
  readonly prompt: SignInPrompt | null
  readonly closed: M
  readonly retried: M
}

const instructions = <M>(h: Html.H<M>, { provider, url, code }: SignInPrompt) => {
  if (url === null) {
    return [h.p.class('dialog-note').attr('role', 'status').children('Starting sign-in…')]
  }

  return [
    h.p.class('dialog-note').children(`Open the sign-in page to connect your ${provider} account.`),
    code !== null &&
      h.dl
        .class('dialog-facts')
        .children(
          h.div
            .class('dialog-fact')
            .children(h.dt.children('Code'), h.dd.class('dialog-mono').children(code)),
        ),
    h.a
      .class(buttonClass({ variant: 'secondary' }), 'sign-in-link')
      .attrs({ href: url, target: '_blank', rel: 'noopener noreferrer' })
      .children('Open sign-in page'),
  ]
}

export const signInDialog = <M>(h: Html.H<M>, { prompt, closed, retried }: SignInDialog<M>) =>
  Dialog(h, {
    key: 'account-sign-in',
    props: { open: prompt !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => closed,
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport')).children(
            prompt !== null &&
              dialog.popup(h.div.class('dialog sign-in-dialog')).children(
                h.div
                  .class('dialog-header')
                  .children(
                    dialog
                      .title(h.h2.class('dialog-title'))
                      .children(`Add ${prompt.provider} account`),
                  ),
                h.div.class('dialog-body').children(instructions(h, prompt)),
                h.div.class('dialog-footer').children(
                  h.p
                    .class('dialog-status')
                    .attr('role', prompt.failed ? 'alert' : undefined)
                    .children(prompt.failed ? 'Sign-in did not finish. Try again.' : ''),
                  h.div.class('dialog-actions').children(
                    dialog
                      .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
                      .children('Cancel'),
                    prompt.failed &&
                      h.button
                        .class(buttonClass({ variant: 'primary' }))
                        .attr('type', 'button')
                        .on('click', retried)
                        .children('Try again'),
                  ),
                ),
              ),
          ),
        ),
      ),
  })
