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

const props = { project: null, live: true, models: noModelPreferences, skillsInSlashMenu: true }

const edited = (text: string): FieldChange => ({
  _tag: 'Edited',
  message: { text, mentions: [] },
  caret: { start: text.length, end: text.length },
})

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const rows = HtmlLocator.role('option')

test('warns while the draft holds the 10,000 character limit', () => {
  const notice = HtmlLocator.role('alert')

  HtmlScene.start(NewChatNoDeps, props)
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .mounted(ChipEditor, edited('a'.repeat(10_000)))
    .expect(notice)
    .toHaveText('Messages are limited to 10,000 characters. Text beyond that is not added.')
    .mounted(ChipEditor, edited('a'.repeat(9999)))
    .expect(notice)
    .toBeAbsent()
})

test('lists only the commands that apply to a new chat and runs one at once', () => {
  HtmlScene.start(NewChatNoDeps, props)
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .mounted(ChipEditor, edited('/'))
    .loaded('skills', [])
    .expect(rows)
    .toHaveCount(1)
    .expect(rows)
    .toHaveText('/modelSwitch the model of this chat')
    .mounted(ChipEditor, edited('/st'))
    .expect(Locator.text('No matching command or skill'))
    .toExist()
    .mounted(ChipEditor, edited('/mo'))
    .keydown(draft, 'Enter')
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .expect(HtmlLocator.role('listbox', { name: 'Commands' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('dialog'))
    .toExist()
})

test('lists only commands on / and loads no skills when skills are off the slash menu', () => {
  const view = HtmlScene.start(NewChatNoDeps, { ...props, skillsInSlashMenu: false })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .mounted(ChipEditor, edited('/st'))
    .expect(Locator.text('No matching command', { exact: true }))
    .toExist()

  expect(view.queryInfo.find(({ name }) => name === 'skills')?.args).toBeUndefined()
})

test('searches the files of the chosen project on @ and creates the chat with the picked file', () => {
  const path = 'src/schema.sql'
  const label = `@${path}`

  const view = HtmlScene.start(NewChatNoDeps, props)
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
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
        autofocus: true,
      }),
    )
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    text: `Check ${label} `,
    mentions: [{ start: 6, end: 6 + label.length, target: { _tag: 'File', path } }],
  })
})

test('lists the skills of the chosen project after Commands and creates the chat with the picked skill', () => {
  const label = '/testing'

  const view = HtmlScene.start(NewChatNoDeps, props)
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .mounted(ChipEditor, edited('Use /te'))

  expect(view.queryInfo.find(({ name }) => name === 'skills')?.args).toEqual({
    scope: { _tag: 'NewChat', project: '/fixture', checkout: { _tag: 'Current' } },
  })

  view
    .loaded('skills', [
      { name: 'testing', description: 'Choose test layers', source: 'Project' },
      { name: 'technical-writing', description: 'Write clear docs', source: 'Personal' },
    ])
    .expect(rows)
    .toHaveCount(2)
    .expect(Locator.and(rows, Locator.attr('aria-selected', 'true')))
    .toHaveText('/testingChoose test layersProject')
    .keydown(draft, 'Tab')
    .expectMount(
      ChipEditor({
        value: {
          text: `Use ${label} `,
          mentions: [
            {
              start: 4,
              end: 4 + label.length,
              target: ChipTarget.Skill({ name: 'testing', source: 'Project' }),
            },
          ],
        },
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    text: `Use ${label} `,
    mentions: [
      {
        start: 4,
        end: 4 + label.length,
        target: { _tag: 'Skill', name: 'testing', source: 'Project' },
      },
    ],
  })
})

test('lists only the skills of the chosen project on $ and picks the active one', () => {
  const label = '/testing'

  HtmlScene.start(NewChatNoDeps, props)
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .mounted(ChipEditor, edited('$'))
    .loaded('skills', [
      { name: 'testing', description: 'Choose test layers', source: 'Project' },
      { name: 'technical-writing', description: 'Write clear docs', source: 'Personal' },
    ])
    .expect(HtmlLocator.role('listbox', { name: 'Skills' }))
    .toExist()
    .expect(rows)
    .toHaveCount(2)
    .keydown(draft, 'Enter')
    .expectMount(
      ChipEditor({
        value: {
          text: `${label} `,
          mentions: [
            {
              start: 0,
              end: label.length,
              target: ChipTarget.Skill({ name: 'testing', source: 'Project' }),
            },
          ],
        },
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
})
