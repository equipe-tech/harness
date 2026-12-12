import { beforeAll, expect, test } from 'bun:test'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./ChipEditor.submit.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing chip editor fixture bundle')
  }

  fixture = await bundle.text()
})

test.each([
  {
    action: 'Enter',
    submit:
      "field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))",
  },
  { action: 'Send', submit: "document.querySelector('button[type=submit]').click()" },
])(
  'includes the last edit and its mention when $action immediately follows input',
  async ({ submit }) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

    await page.navigate('data:text/html,<title>Chip editor</title>')

    await page.evaluate(`(() => { ${fixture} })()`)

    const submission = await page.evaluate(`new Promise((resolve) => {
      document.addEventListener('submitted', event => resolve(event.detail), { once: true })
      const field = document.querySelector('[role=textbox]')
      field.focus()
      getSelection().selectAllChildren(field)
      getSelection().collapseToEnd()
      field.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertText', data: '9', bubbles: true, cancelable: true
      }))
      ${submit}
    })`)

    expect(submission).toEqual({
      _tag: 'Submitted',
      message: {
        text: 'Check @src/a.ts 6789',
        mentions: [{ start: 6, end: 15, target: { _tag: 'File', path: 'src/a.ts' } }],
      },
      caret: { start: 20, end: 20 },
    })
  },
)
