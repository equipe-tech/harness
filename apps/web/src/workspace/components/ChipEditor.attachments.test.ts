import { expect, test } from 'bun:test'

import { serveBrowserFixture } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ChipEditor.attachments.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

type State = {
  readonly text: string
  readonly chips: ReadonlyArray<string>
  readonly files: ReadonlyArray<string>
  readonly notice: string
}

const act = async (body: string, script: string) => {
  const page = await openPage({ width: 600, height: 500, body })

  return page.evaluate<State>(`(async () => {
    const field = document.querySelector('[role=textbox]')
    const settled = () => new Promise((resolve) => setTimeout(resolve, 60))
    const transfer = (text, files) => {
      const data = new DataTransfer()
      if (text !== '') data.setData('text/plain', text)
      for (const [name, type] of files) data.items.add(new File(['bytes'], name, { type }))
      return data
    }
    const send = (type, data, target) => {
      const event = type === 'paste'
        ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
        : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true })
      target.dispatchEvent(event)
    }
    const paste = (text, files = []) => send('paste', transfer(text, files), field)
    const drop = (files, target = document.querySelector('h1')) => send('drop', transfer('', files), target)
    const pasteAsText = () => {
      const mac = /mac/i.test(navigator.platform)
      field.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'v', code: 'KeyV', shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true
      }))
    }
    const undo = () => field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true }))
    const select = (all) => {
      getSelection().selectAllChildren(field)
      if (!all) getSelection().collapseToEnd()
      document.dispatchEvent(new Event('selectionchange'))
    }
    field.focus()
    select(false)
    await settled()
    ${script}
    await settled()
    return {
      text: field.textContent,
      chips: [...field.querySelectorAll('.mention-chip')].map((chip) => chip.textContent),
      files: [...document.querySelectorAll('li')].map((item) => item.textContent),
      notice: document.querySelector('output').textContent
    }
  })()`)
}

const body = '<body data-text="Start">'

test('pastes text that does not fit as numbered attachments and keeps the draft', async () => {
  const state = await act(
    body,
    "paste('x'.repeat(9996)); await settled(); paste('y'.repeat(40000))",
  )

  expect(state).toEqual({
    text: 'Start',
    chips: [],
    files: ['pasted-text.txt', 'pasted-text-2.txt'],
    notice: '',
  })
})

test('a folded paste replaces the selected text and undo brings it back', async () => {
  const replaced = await act(body, "select(true); paste('x'.repeat(40000))")

  const undone = await act(body, "select(true); paste('x'.repeat(40000)); await settled(); undo()")

  expect([replaced.text.trim(), replaced.files]).toEqual(['', ['pasted-text.txt']])
  expect([undone.text, undone.files]).toEqual(['Start', ['pasted-text.txt']])
})

test('paste as text stays inline once, says what was cut, and ignores files beside the text', async () => {
  const fits = await act(body, "pasteAsText(); paste(' kept', [['kept.pdf', 'application/pdf']])")

  const cut = await act(body, "pasteAsText(); paste('x'.repeat(40000))")

  const next = await act(
    body,
    "pasteAsText(); paste(' one'); await settled(); paste('x'.repeat(40000))",
  )

  expect(fits).toEqual({ text: 'Start kept', chips: [], files: [], notice: '' })

  expect([cut.text.length, cut.files, cut.notice]).toEqual([
    10_000,
    [],
    'Messages are limited to 10,000 characters. Text beyond that is not added.',
  ])

  expect([next.text, next.files]).toEqual(['Start one', ['pasted-text.txt']])
})

test('takes files from paste and drop, and keeps images as chips in the text', async () => {
  const state = await act(
    body,
    "paste('report.pdf', [['report.pdf', 'application/pdf']]); await settled(); drop([['notes.md', ''], ['chart.png', 'image/png']])",
  )

  expect(state).toEqual({
    text: 'Start chart.png ',
    chips: ['chart.png'],
    files: ['report.pdf', 'notes.md', 'chart.png'],
    notice: '',
  })
})

test('a model without image input takes a dropped file and refuses an image', async () => {
  const state = await act(
    '<body data-text="Start" data-text-model>',
    "drop([['notes.md', ''], ['chart.png', 'image/png']])",
  )

  expect(state).toEqual({
    text: 'Start',
    chips: [],
    files: ['notes.md'],
    notice: 'This model does not accept images.',
  })
})

test('refuses a dropped folder and takes the file beside it', async () => {
  const state = await act(
    body,
    `
      const entry = DataTransferItem.prototype.webkitGetAsEntry
      DataTransferItem.prototype.webkitGetAsEntry = function () {
        return { isDirectory: this.getAsFile().name === 'src' }
      }
      drop([['src', ''], ['notes.md', '']])
      DataTransferItem.prototype.webkitGetAsEntry = entry
    `,
  )

  expect([state.files, state.notice]).toEqual([
    ['notes.md'],
    'Folders cannot be attached. Attach the files inside instead.',
  ])
})

test('an answer takes no files and cuts a long paste with a notice, as before', async () => {
  const state = await act(
    '<body data-text="Start" data-answer>',
    "drop([['notes.md', '']]); paste('x'.repeat(40000))",
  )

  expect([state.text.length, state.files]).toEqual([10_000, []])
  expect(state.notice).toStartWith('Messages are limited to 10,000 characters.')
})
