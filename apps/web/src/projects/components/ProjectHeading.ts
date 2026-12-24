import { projectNameLimit } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { inlineRenameField } from '../../workspace/components/InlineRenameField.ts'
import type { InlineRename } from '../../workspace/inline-rename.ts'

type ProjectHeading = {
  readonly project: string
  readonly name: string
  readonly collapsed: boolean
  readonly count: number
  readonly menuOpen: boolean
  readonly rename: InlineRename | null
}

type ProjectHeadingActions<M> = {
  readonly toggled: M
  readonly startedChat: M | false
  readonly changedMenu: (open: boolean) => M
  readonly startedRename: M | false
  readonly openedSettings: M
  readonly editedName: (name: string) => M
  readonly submittedName: M
  readonly cancelledRename: M
}

type Option<M> = {
  readonly value: string
  readonly label: string
  readonly icon: IconName
  readonly message: M
}

const initial = (name: string) => name.slice(0, 1).toUpperCase()

const avatar = <M>(h: Html.H<M>, name: string) =>
  h.span.class('avatar').attr('aria-hidden', 'true').children(initial(name))

const optionsMenu = <M>(
  h: Html.H<M>,
  heading: ProjectHeading,
  actions: ProjectHeadingActions<M>,
) => {
  const options: ReadonlyArray<Option<M>> = [
    ...(actions.startedRename === false
      ? []
      : [
          {
            value: 'rename',
            label: 'Rename',
            icon: 'pen' as const,
            message: actions.startedRename,
          },
        ]),
    {
      value: 'settings',
      label: 'Project settings',
      icon: 'sliders',
      message: actions.openedSettings,
    },
  ]

  const byValue = new Map(options.map((option) => [option.value, option.message]))

  return Menu(h, {
    key: `project-options-${heading.project}`,
    props: {
      open: heading.menuOpen,
      items: options.map(({ value, label }) => ({ value, label })),
      side: 'bottom',
      align: 'end',
      sideOffset: 4,
    },
    onEmit: {
      RequestedOpen: () => actions.changedMenu(true),
      RequestedClose: () => actions.changedMenu(false),
      Picked: ({ value }) => byValue.get(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.class('project-options').children(
        menu
          .trigger({
            element: h.button
              .class(
                `project-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`,
              )
              .attrs({ 'aria-label': `${heading.name} options`, title: 'Project options' }),
          })
          .children(icon(h, 'more')),
        menu.positioner(h.div.class('menu-positioner')).children(
          menu.popup(h.div.class('menu project-options-menu')).children(
            options.map((option) =>
              menu
                .item({
                  element: h.div.key(option.value).class('menu-item'),
                  value: option.value,
                })
                .children(icon(h, option.icon), h.span.class('truncate').children(option.label)),
            ),
          ),
        ),
      ),
  })
}

export const projectHeading = <M>(
  h: Html.H<M>,
  heading: ProjectHeading,
  actions: ProjectHeadingActions<M>,
) => {
  if (heading.rename !== null) {
    return inlineRenameField(
      h,
      {
        label: `Rename ${heading.name}`,
        limit: projectNameLimit,
        leading: [avatar(h, heading.rename.draft || heading.name)],
        rename: heading.rename,
      },
      {
        edited: actions.editedName,
        submitted: actions.submittedName,
        cancelled: actions.cancelledRename,
      },
    )
  }

  return h.div
    .class('project-head')
    .attr('data-menu-open', heading.menuOpen ? '' : undefined)
    .children(
      h.button
        .class('project-row')
        .attr('data-drop-project', heading.project)
        .attrs({ type: 'button', 'aria-expanded': `${!heading.collapsed}`, title: heading.name })
        .on('click', actions.toggled)
        .children(
          h.span.class('project-glyph').children(avatar(h, heading.name), icon(h, 'chevronDown')),
          h.span.class('thread-title').children(heading.name),
          heading.collapsed && h.span.class('sidebar-count').children(String(heading.count)),
        ),
      h.span.class('project-actions').children(
        actions.startedChat !== false &&
          h.button
            .class(
              `project-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`,
            )
            .attrs({
              type: 'button',
              'aria-label': `New chat in ${heading.name}`,
              title: 'New chat',
            })
            .on('click', actions.startedChat)
            .children(icon(h, 'plus')),
        optionsMenu(h, heading, actions),
      ),
    )
}
