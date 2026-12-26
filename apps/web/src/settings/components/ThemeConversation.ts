import { Record, String as Str } from 'effect'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { styleVariables } from '#components/StyleVariables'
import { threadStatus } from '#components/ThreadStatus'

import type { Palette } from '../theme-colors.ts'

const PreviewColors = styleVariables('ThemeConversation')

const sidebar = <M>(h: Html.H<M>) =>
  h.div
    .class('theme-sample-sidebar')
    .children(
      h.div.children(icon(h, 'newChat'), 'New chat'),
      h.div.class('theme-sample-project').children(icon(h, 'folder'), 'Storefront'),
      h.div.class('theme-sample-current').children(threadStatus(h, 'Done'), 'Welcome'),
      h.div.children(threadStatus(h, 'Running'), 'Cart tests'),
      h.div.children(threadStatus(h, 'Idle'), 'Checkout'),
    )

const conversation = <M>(h: Html.H<M>) =>
  h.div
    .class('theme-sample-chat')
    .children(
      h.div.class('theme-sample-message').children('Greet returning users'),
      h.div.children('Updated the ', h.mark.children('greeting'), '.'),
      h.code.children(
        h.span.class('theme-sample-keyword').children('const '),
        h.span.class('theme-sample-variable').children('title'),
        ' = ',
        h.span.class('theme-sample-string').children('"Welcome back!"'),
      ),
      h.div
        .class('theme-sample-composer')
        .children(
          icon(h, 'plus'),
          h.span.class('truncate').children('Ask a follow-up'),
          h.span.class('theme-sample-send').children(icon(h, 'send')),
        ),
    )

export const themeConversation = <M>(h: Html.H<M>, palette: Palette) =>
  h.div
    .class('theme-sample')
    .attrs({ role: 'img', 'aria-label': 'Conversation preview' })
    .onMount(
      PreviewColors({
        variables: Record.mapKeys(palette, (role) => `--sample-${Str.kebabCase(role)}`),
      }),
    )
    .children(sidebar(h), conversation(h))
