import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { run } from './app-play.test-utils.ts'
import { edited } from './app-scene.test-utils.ts'
import { parentId, parentThread, sideChatServer } from './side-chats.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'

const image = {
  id: AttachmentId.make('a'.repeat(64)),
  name: 'plan.png',
  mediaType: 'image/png',
  size: 1,
  sha256: 'a'.repeat(64),
} as const

const { runId: _run, ...settledParent } = parentThread

const source: ThreadDetail = {
  ...settledParent,
  status: 'Idle',
  sequence: 4,
  timeline: [
    {
      _tag: 'Message',
      sequence: 1,
      role: 'User',
      inputId: InputId.make('first'),
      text: 'Audit @src/money.ts now.',
      mentions: [{ start: 6, end: 19, target: { _tag: 'File', path: 'src/money.ts' } }],
      attachments: [image],
      sentAt: null,
    },
    { _tag: 'Message', sequence: 2, role: 'Assistant', text: 'Done.', sentAt: null, final: true },
    {
      _tag: 'Message',
      sequence: 3,
      role: 'User',
      inputId: InputId.make('second'),
      text: 'And the tax?',
      sentAt: null,
    },
    { _tag: 'Message', sequence: 4, role: 'Assistant', text: 'Up.', sentAt: null, final: true },
  ],
}

const editButtons = HtmlLocator.role('button', { name: 'Edit from here' })
const firstEdit = Locator.inside(Locator.attr('data-entry', '1'), editButtons)
const secondEdit = Locator.inside(Locator.attr('data-entry', '3'), editButtons)
const dialog = HtmlLocator.role('alertdialog', { name: 'Edit from here?' })
const confirm = HtmlLocator.role('button', { name: 'Edit message' })
const field = HtmlLocator.role('textbox', { name: 'Message draft' })
const send = HtmlLocator.role('button', { name: 'Send message' })
const tray = HtmlLocator.role('group', { name: 'Message edit' })
const cancel = Locator.inside(tray, HtmlLocator.role('button', { name: 'Cancel' }))

const opened = (thread: ThreadDetail, answers?: Parameters<typeof sideChatServer>[1]) =>
  Effect.gen(function* () {
    const server = yield* sideChatServer([thread], answers)

    const play = yield* HtmlPlay.make(server.app(KeyValueStore.layerMemory), {
      selected: parentId,
    })

    const edits = () =>
      server.received.flatMap((entry) => (entry._tag === 'Edit' ? [entry.request] : []))

    return { ...server, play, edits }
  })

const sent = (received: Effect.Success<ReturnType<typeof opened>>['received']) =>
  received.flatMap((entry) => (entry._tag === 'Submit' ? [entry.request.text] : []))

test('restores the message with its mention and image, and returns the draft after the send', () =>
  run(
    Effect.gen(function* () {
      const { play, edit, edits, received } = yield* opened(source)

      yield* play.mounted(field, ChipEditor, edited('Half a thought'))

      yield* play.click(firstEdit)

      yield* play.expect(dialog).toHaveText(/Files are not restored/u)

      yield* play.click(confirm)

      yield* play.expect(tray).toExist()

      yield* play.click(send)

      yield* play.expect(tray).toBeAbsent()

      expect(edits()).toMatchObject([
        {
          id: parentId,
          text: 'Audit @src/money.ts now.',
          attachmentIds: [image.id],
          mentions: [{ start: 6, end: 19, target: { _tag: 'File', path: 'src/money.ts' } }],
          replaces: { inputId: 'first', latest: 'second' },
        },
      ])

      expect(sent(received)).toEqual([])

      yield* edit(parentId, (thread) => ({
        ...thread,
        sequence: 6,
        timeline: [
          {
            _tag: 'Message',
            sequence: 6,
            role: 'User',
            inputId: edits()[0]?.inputId ?? InputId.make('missing'),
            text: 'Audit @src/money.ts now.',
            sentAt: null,
          },
        ],
      }))

      yield* play.click(send)

      expect(sent(received)).toEqual(['Half a thought'])
    }),
  ))

test('cancel returns the draft that was being written', () =>
  run(
    Effect.gen(function* () {
      const { play, edits, received } = yield* opened(source)

      yield* play.mounted(field, ChipEditor, edited('Half a thought'))

      yield* play.click(secondEdit)

      yield* play.click(confirm)

      yield* play.click(cancel)

      yield* play.expect(tray).toBeAbsent()

      yield* play.click(send)

      expect(sent(received)).toEqual(['Half a thought'])

      expect(edits()).toEqual([])
    }),
  ))

test('an edited message that starts with a side chat command is sent as the edit', () =>
  run(
    Effect.gen(function* () {
      const { play, edits, received } = yield* opened(source)

      yield* play.click(secondEdit)

      yield* play.click(confirm)

      yield* play.mounted(field, ChipEditor, edited('/btw And the tax?'))

      yield* play.click(send)

      yield* play.expect(tray).toBeAbsent()

      expect(edits()).toMatchObject([{ text: '/btw And the tax?' }])
      expect(received.some(({ _tag }) => _tag === 'Start')).toBe(false)
    }),
  ))

test('a lost reply repeats the same edit, and a changed conversation keeps the text', () =>
  run(
    Effect.gen(function* () {
      let reason: WorkspaceError['reason'] = 'Unavailable'

      const { play, edits } = yield* opened(source, {
        edits: () => Effect.suspend(() => Effect.fail(new WorkspaceError({ reason }))),
      })

      yield* play.click(secondEdit)

      yield* play.click(confirm)

      yield* play.click(send)

      yield* TestClock.adjust('1 second')

      yield* play.expect(tray).toExist()

      reason = 'InvalidInput'

      yield* play.click(send)

      yield* play.expect(Locator.text(/This conversation changed in the meantime/u)).toExist()

      yield* play.expect(tray).toExist()

      expect(edits()).toHaveLength(4)
      expect(edits().at(-1)?.text).toBe('And the tax?')
      expect(new Set(edits().map(({ inputId }) => inputId)).size).toBe(1)
    }),
  ))

test('a live run blocks the edit', () =>
  run(
    Effect.gen(function* () {
      const { play } = yield* opened({ ...parentThread, ...source, status: 'Running' })

      yield* play.expect(Locator.and(editButtons, Locator.attr('disabled'))).toHaveCount(2)
    }),
  ))
