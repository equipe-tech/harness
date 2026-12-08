import { expect, test } from 'bun:test'

import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { noModelPreferences } from '../../settings/model-preferences.ts'
import { ChipTarget, emptyMessage } from '../message-draft.ts'
import { ChipEditor } from './ChipEditor.ts'
import type { FieldChange } from './ChipEditor.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'

const choices: NewChat = {
  quotas: {},
  host: 'fixture',
  projects: [{ name: 'fixture', path: '/fixture' }],
  models: [
    {
      id: 'sol',
      name: 'Sol',
      provider: 'Codex',
      thinkingLevels: ['low', 'high'],
      speeds: ['standard'],
    },
  ],
  accounts: [],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

const checkout: ProjectCheckout = {
  project: '/fixture',
  current: null,
  branches: [],
  worktrees: [],
}

const props = { project: null, live: true, models: noModelPreferences }

const edited = (text: string): FieldChange => ({
  _tag: 'Edited',
  message: { text, mentions: [] },
  caret: { start: text.length, end: text.length },
})

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const rows = HtmlLocator.role('option')

test('lists only the commands that apply to a new chat and runs one at once', () => {
  HtmlScene.start(NewChatNoDeps, props)
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false }))
    .mounted(ChipEditor, edited('/'))
    .expect(rows)
    .toHaveCount(1)
    .expect(rows)
    .toHaveText('/modelSwitch the model of this chat')
    .mounted(ChipEditor, edited('/st'))
    .expect(Locator.text('No matching command'))
    .toExist()
    .mounted(ChipEditor, edited('/mo'))
    .keydown(draft, 'Enter')
    .fire(draft, 'keyup', { key: 'Enter', shift: false, composing: false })
    .expectMount(ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false }))
    .expect(HtmlLocator.role('listbox', { name: 'Commands' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('dialog'))
    .toExist()
})

test('searches the files of the chosen project on @ and creates the chat with the picked file', () => {
  const path = 'src/schema.sql'
  const label = `@${path}`

  const view = HtmlScene.start(NewChatNoDeps, props)
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false }))
    .mounted(ChipEditor, edited('Check @sch'))

  expect(view.queryInfo.find(({ name }) => name === 'files')?.args).toEqual({
    scope: { _tag: 'NewChat', project: '/fixture', checkout: { _tag: 'Current' } },
    query: 'sch',
  })

  view
    .loaded('files', [path])
    .click(Locator.inside(rows, Locator.text('schema.sql', { exact: true })))
    .expectMount(
      ChipEditor({
        value: {
          text: `Check ${label} `,
          mentions: [{ start: 6, end: 6 + label.length, target: ChipTarget.File({ path }) }],
        },
        readOnly: false,
        acceptsImages: false,
      }),
    )
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    text: `Check ${label} `,
    mentions: [{ start: 6, end: 6 + label.length, target: { _tag: 'File', path } }],
  })
})
