import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { choiceMenu } from '../../workspace/components/ChoiceMenu.ts'

export type AccountAction = 'MakeDefault' | 'SignOut'

type AccountMenu<M> = {
  readonly id: string
  readonly label: string
  readonly open: boolean
  readonly isDefault: boolean
  readonly busy: boolean
  readonly changedOpen: (open: boolean) => M
  readonly picked: (action: AccountAction) => M
}

export const accountMenu = <M>(h: Html.H<M>, options: AccountMenu<M>) => {
  const signOut = {
    value: 'SignOut',
    label: 'Sign out',
    message: options.picked('SignOut'),
    disabled: options.busy,
    danger: true,
  }

  const makeDefault = {
    value: 'MakeDefault',
    label: 'Make default',
    message: options.picked('MakeDefault'),
    disabled: options.busy,
  }

  return choiceMenu(h, {
    key: `${options.id}-menu`,
    id: options.id,
    disabled: options.busy,
    open: options.open,
    label: `Options for ${options.label}`,
    title: 'Account options',
    look: buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }),
    wrapperClass: 'account-menu',
    menuClass: 'account-menu-popup',
    sideOffset: 6,
    content: icon(h, 'more'),
    choices: options.isDefault ? [signOut] : [makeDefault, signOut],
    changed: options.changedOpen,
  })
}
