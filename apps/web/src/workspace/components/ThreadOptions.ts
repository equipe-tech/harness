import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { choiceMenu } from './ChoiceMenu.ts'

type ThreadOptions<M> = {
  readonly open: boolean
  readonly archived: boolean
  readonly busy: boolean
  readonly archiveDisabled: boolean
  readonly changedOpen: (open: boolean) => M
  readonly archive: M
  readonly unarchive: M
  readonly remove: M | false
}

export const threadOptions = <M>(h: Html.H<M>, options: ThreadOptions<M>) =>
  choiceMenu(h, {
    key: 'thread-options',
    id: 'thread-options',
    open: options.open,
    label: 'Thread options',
    look: buttonClass({ variant: 'ghost', iconOnly: true }),
    wrapperClass: 'thread-options',
    menuClass: 'thread-options-menu',
    sideOffset: 6,
    content: icon(h, 'more'),
    choices: [
      {
        ...(options.archived
          ? {
              value: 'unarchive',
              label: 'Unarchive',
              icon: 'unarchive',
              shortcut: 'U',
              message: options.unarchive,
            }
          : {
              value: 'archive',
              label: 'Archive',
              icon: 'archive',
              shortcut: 'A',
              message: options.archive,
            }),
        disabled: options.archiveDisabled,
      },
      ...(options.remove === false
        ? []
        : [
            {
              value: 'delete',
              label: 'Delete',
              icon: 'trash' as const,
              shortcut: 'D',
              message: options.remove,
              disabled: options.busy,
              danger: true,
            },
          ]),
    ],
    changed: options.changedOpen,
  })
