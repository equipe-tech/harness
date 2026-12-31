import { projectNameLimit } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { projectAvatar } from '#components/ProjectAvatar'

import { choiceMenu } from '../../workspace/components/ChoiceMenu.ts'
import type { Choice, MenuOwner } from '../../workspace/components/ChoiceMenu.ts'
import { inlineRenameField } from '../../workspace/components/InlineRenameField.ts'
import type { InlineRename } from '../../workspace/inline-rename.ts'
import type { HeadingMenu } from '../../workspace/sidebar-groups.ts'

type ProjectHeading = {
  readonly project: string
  readonly name: string
  readonly collapsed: boolean
  readonly count: number
  readonly menu: HeadingMenu | null
  readonly rename: InlineRename | null
}

type ProjectHeadingActions<M> = {
  readonly toggled: M
  readonly startedChat: M | false
  readonly changedMenu: (open: boolean, context: boolean) => M
  readonly startedRename: M | false
  readonly openedSettings: M
  readonly captain?: { readonly label: string; readonly message: M } | false
  readonly editedName: (name: string) => M
  readonly submittedName: M
  readonly cancelledRename: M
}

const optionsMenu = <M>(
  h: Html.H<M>,
  heading: ProjectHeading,
  actions: ProjectHeadingActions<M>,
  owner: MenuOwner<M>,
) => {
  const choices: ReadonlyArray<Choice<M>> = [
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
    ...(actions.captain
      ? [{ value: 'captain', icon: 'delegate' as const, ...actions.captain }]
      : []),
    {
      value: 'settings',
      label: 'Project settings',
      icon: 'sliders',
      message: actions.openedSettings,
    },
  ]

  return choiceMenu(h, {
    key: `project-options-${heading.project}`,
    open: heading.menu !== null,
    label: `${heading.name} options`,
    title: 'Project options',
    look: `project-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`,
    wrapperClass: 'project-options',
    menuClass: 'project-options-menu',
    content: icon(h, 'more'),
    choices,
    changed: actions.changedMenu,
    context: heading.menu?.context === true,
    owner,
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
        leading: [projectAvatar(h, heading.rename.draft || heading.name)],
        rename: heading.rename,
      },
      {
        edited: actions.editedName,
        submitted: actions.submittedName,
        cancelled: actions.cancelledRename,
      },
    )
  }

  const area = h.div
    .class('project-head')
    .attr('data-menu-open', heading.menu === null ? undefined : '')

  const content = (options: View.Content<M, never>) => [
    h.button
      .class('project-row')
      .attr('data-drop-project', heading.project)
      .attrs({ type: 'button', 'aria-expanded': `${!heading.collapsed}`, title: heading.name })
      .on('click', actions.toggled)
      .children(
        h.span
          .class('project-glyph')
          .children(projectAvatar(h, heading.name), icon(h, 'chevronDown')),
        h.span.class('thread-title').children(heading.name),
        heading.collapsed && h.span.class('sidebar-count').children(String(heading.count)),
      ),
    h.span.class('project-actions').children(
      actions.startedChat !== false &&
        h.button
          .class(`project-action ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`)
          .attrs({
            type: 'button',
            'aria-label': `New chat in ${heading.name}`,
            ...describedHint('New chat'),
          })
          .on('click', actions.startedChat)
          .children(icon(h, 'plus')),
      options,
    ),
  ]

  return optionsMenu(h, heading, actions, {
    wrap: (children) => h.div.children(children),
    area,
    content,
  })
}
