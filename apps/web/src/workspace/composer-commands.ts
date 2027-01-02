import { Schema } from 'effect'

import type { DrawerRow } from './components/ComposerDrawer.ts'

export const CommandName = Schema.Literals([
  'model',
  'stop',
  'compact',
  'archive',
  'new',
  'btw',
  'side',
])

export type CommandName = typeof CommandName.Type

export type ComposerCommand<C, M> = {
  readonly name: CommandName
  readonly description: string
  readonly run: (context: C) => M | undefined
}

export const commandRows = <C, M, R>(
  commands: ReadonlyArray<ComposerCommand<C, M>>,
  context: C,
  query: string,
  ran: (name: CommandName) => R,
): ReadonlyArray<DrawerRow<R>> =>
  commands.flatMap(({ name, description, run }) =>
    name.includes(query.toLowerCase()) && run(context) !== undefined
      ? [{ key: name, label: `/${name}`, description, picked: ran(name) }]
      : [],
  )

export const commandMessage = <C, M>(
  commands: ReadonlyArray<ComposerCommand<C, M>>,
  context: C,
  name: CommandName,
) => commands.find((command) => command.name === name)?.run(context)
