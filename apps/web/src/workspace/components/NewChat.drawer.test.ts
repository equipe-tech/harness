import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { edited } from '../../app-scene.test-utils.ts'
import { ChipTarget, emptyMessage } from '../message-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { ChipEditor } from './ChipEditor.ts'
import { fixtureCheckout, fixtureChoices, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'

const opened = (skillsInSlashMenu = true) =>
  HtmlScene.start(NewChatNoDeps, { ...newChatProps, skillsInSlashMenu })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', fixtureCheckout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const rows = HtmlLocator.role('option')

test('warns while the draft holds the 10,000 character limit', () => {
  const notice = HtmlLocator.role('alert')

  opened()
    .mounted(ChipEditor, edited('a'.repeat(10_000)))
    .expect(notice)
    .toHaveText('Messages are limited to 10,000 characters. Text beyond that is not added.')
    .mounted(ChipEditor, edited('a'.repeat(9999)))
    .expect(notice)
    .toBeAbsent()
})

test('lists only the commands that apply to a new chat and runs one at once', () => {
  opened()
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
  const view = opened(false)
    .mounted(ChipEditor, edited('/st'))
    .expect(Locator.text('No matching command', { exact: true }))
    .toExist()

  expect(view.queryInfo.find(({ name }) => name === 'skills')?.args).toBeUndefined()
})

test('searches the files of the chosen project on @ and creates the chat with the picked file', () => {
  const path = 'src/schema.sql'
  const label = `@${path}`

  const view = opened().mounted(ChipEditor, edited('Check @sch'))

  expect(view.queryInfo.find(({ name }) => name === 'files')?.args).toEqual({
    scope: { _tag: 'NewChat', project: '/fixture', checkout: { _tag: 'Current' } },
    query: 'sch',
  })

  view
    .keepPending('workspace')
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

test('waits for the spaced file query and inserts only its current result on Tab', () => {
  const view = opened()
    .mounted(ChipEditor, edited('abrir @Meu'))
    .loaded('files', ['Meu.ts'])
    .mounted(ChipEditor, edited('abrir @Meu '))
    .mounted(ChipEditor, edited('abrir @Meu Arquivo.ts'))

  expect(view.queryInfo.find(({ name }) => name === 'files')?.args).toEqual({
    scope: { _tag: 'NewChat', project: '/fixture', checkout: { _tag: 'Current' } },
    query: 'Meu Arquivo.ts',
  })

  view
    .keepPending('workspace')
    .keepPending('files')
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('files', ['src/Meu Arquivo.ts'])
    .keydown(draft, 'Tab')
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    text: 'abrir @src/Meu Arquivo.ts ',
    mentions: [{ start: 6, end: 25, target: { _tag: 'File', path: 'src/Meu Arquivo.ts' } }],
  })
})

test('creates the chat with a thread of the chosen project picked from the workspace', () => {
  const thread = {
    id: ThreadId.make('plan'),
    project: '/fixture',
    projectName: 'fixture',
    title: 'Release plan',
    provider: 'Codex' as const,
    status: 'Done' as const,
    lastActivityAt: null,
  }

  const foreign = { ...thread, id: ThreadId.make('foreign'), project: '/other' }

  const view = opened()
    .mounted(ChipEditor, edited('Follow @release'))
    .loaded('workspace', { threads: [foreign, thread], preview: false })
    .keepPending('files')
    .expect(rows)
    .toHaveCount(1)
    .keydown(draft, 'Enter')
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    text: 'Follow @Release plan ',
    mentions: [{ start: 7, end: 20, target: { _tag: 'Thread', thread: 'plan' } }],
  })
})

test('follows the workspace and the clock only while @ is open', () => {
  const thread = {
    id: ThreadId.make('plan'),
    project: '/fixture',
    projectName: 'fixture',
    title: 'Release plan',
    provider: 'Codex' as const,
    status: 'Idle' as const,
    lastActivityAt: 0,
  }

  const view = HtmlScene.start(NewChatNoDeps, { ...newChatProps, threads: [thread] })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', fixtureCheckout)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )

  const followed = () => ({
    workspace: view.queryInfo.find(({ name }) => name === 'workspace')?.args,
    clock: view.subscriptions.includes('mention-clock'),
  })

  const idle = { workspace: undefined, clock: false }

  expect(followed()).toEqual(idle)

  view.mounted(ChipEditor, edited('Follow @release')).keepPending('files').keepPending('workspace')

  expect(followed()).toEqual({ workspace: {}, clock: true })

  view
    .subscription('mention-clock', NewChatMessage.UpdatedMentionTime({ now: 7_200_000 }))
    .expect(rows)
    .toHaveText('Release planIdle2h ago')
    .mounted(ChipEditor, edited('Follow it'))

  expect(followed()).toEqual(idle)
})

test('decides an Enter from the latest edit and offers no leaving thread', () => {
  const thread = {
    id: ThreadId.make('plan'),
    project: '/fixture',
    projectName: 'fixture',
    title: 'Release plan',
    provider: 'Codex' as const,
    status: 'Done' as const,
    lastActivityAt: null,
  }

  const entered = (text: string, leaving: ReadonlyArray<ThreadId> = []) =>
    Story.start(NewChatNoDeps, { ...newChatProps, leaving, threads: [thread] })
      .loaded('newChat', fixtureChoices)
      .loaded('checkout', fixtureCheckout)
      .send(
        NewChatMessage.EditedDraft({
          message: { text, mentions: [] },
          caret: { start: text.length, end: text.length },
        }),
      )
      .keepPending('files')
      .keepPending('workspace')
      .send(NewChatMessage.EnteredDraft({ newInputId: InputId.make('entered'), shown: null }))
      .expectNone().model.message.text

  expect([
    entered('Follow @release'),
    entered('Follow @release', [thread.id]),
    entered('Follow @plan.md'),
  ]).toEqual(['Follow @Release plan ', 'Follow @release', 'Follow @plan.md'])
})

test('lists the skills of the chosen project after Commands and creates the chat with the picked skill', () => {
  const label = '/testing'

  const view = opened().mounted(ChipEditor, edited('Use /te'))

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

  opened()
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
