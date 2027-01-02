import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./ChipEditor.submit.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const fieldTools = `
  const field = document.querySelector('[role=textbox]')
  const settled = () => new Promise((resolve) => setTimeout(resolve, 60))
  const chips = () => [...field.querySelectorAll('.mention-chip')].map((chip) => chip.textContent)
  const edit = (inputType, data) => field.dispatchEvent(new InputEvent('beforeinput', {
    inputType, data, bubbles: true, cancelable: true
  }))
  const paste = (text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }
  const kept = (key, more) => field.dispatchEvent(new KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true, ...more
  }))
  const press = (label) =>
    [...document.querySelectorAll('button')].find((button) => button.textContent === label).click()
  field.focus()
  getSelection().selectAllChildren(field)
  document.dispatchEvent(new Event('selectionchange'))
`

const dropFile = `
  const dataTransfer = new DataTransfer()
  dataTransfer.setData(
    'application/x-harness-reference',
    JSON.stringify({ _tag: 'File', path: '/work/src/b.ts' }),
  )
  document.querySelector('[data-image-drop] h1').dispatchEvent(
    new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }),
  )
`

test.describe('360 by 740', () => {
  test.use({ viewport: { width: 360, height: 740 } })

  test('reveals a restored draft without taking focus or scrolling its parent', async ({
    page,
  }) => {
    await open(page, {
      body: `<body data-long><input><section style="height:160px;overflow:auto"><div style="height:320px"></div><main></main></section><script>document.querySelector('input').focus();document.querySelector('section').scrollTop = 80</script>`,
    })

    const restored = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    return {
      atEnd: field.scrollTop > 0 && field.scrollTop + field.clientHeight >= field.scrollHeight - 1,
      focused: document.activeElement.tagName,
      parentScroll: document.querySelector('section').scrollTop
    }
  })()`)

    expect(restored).toEqual({ atEnd: true, focused: 'INPUT', parentScroll: 80 })
  })

  test('preserves manual scroll when a mention disappears while the toolbar has focus', async ({
    page,
  }) => {
    await open(page, { body: '<body data-long>' })

    await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    const button = document.querySelector('button[type=button]')
    field.focus()
    getSelection().selectAllChildren(field)
    getSelection().collapseToEnd()
    document.dispatchEvent(new Event('selectionchange'))
    button.focus()
    field.scrollTop = 90
    button.click()
  })()`)

    await until(
      page,
      "document.querySelector('[role=textbox]').textContent.startsWith('Check  678')",
    )

    const reading = await page.evaluate(
      "[document.activeElement.textContent, document.querySelector('[role=textbox]').scrollTop]",
    )

    expect(reading).toEqual(['Remove mention', 90])
  })

  test('undo reveals the earlier focus of a backward selection across multiple screens', async ({
    page,
  }) => {
    await open(page, { body: '<body data-long>' })

    const restored = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    const text = field.lastChild.previousSibling
    const selection = getSelection()
    field.focus()
    selection.setBaseAndExtent(text, 222, text, 82)
    document.dispatchEvent(new Event('selectionchange'))
    field.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'insertText', data: 'x', bubbles: true, cancelable: true
    }))
    field.scrollTop = 0
    field.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'historyUndo', bubbles: true, cancelable: true
    }))
    const range = document.createRange()
    range.setStart(selection.focusNode, selection.focusOffset)
    const focus = range.getBoundingClientRect()
    const box = field.getBoundingClientRect()
    return {
      anchor: selection.anchorOffset,
      focus: selection.focusOffset,
      visible: focus.height > 0 && focus.top >= box.top + 10 && focus.bottom <= box.bottom - 10
    }
  })()`)

    expect(restored).toEqual({ anchor: 222, focus: 82, visible: true })
  })

  test('keeps the edited line visible across wrapping, blank lines and history', async ({
    page,
  }) => {
    await open(page)

    const visibility = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    const selection = getSelection()
    const edit = (inputType, data) => field.dispatchEvent(new InputEvent('beforeinput', {
      inputType, data, bubbles: true, cancelable: true
    }))
    const visible = rect => {
      const box = field.getBoundingClientRect()
      return rect.height > 0 && rect.top >= box.top + 10 && rect.bottom <= box.bottom - 10
    }
    const caretVisible = () => visible(selection.getRangeAt(0).getBoundingClientRect())
    field.focus()
    selection.selectAllChildren(field)
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'wrapped text '.repeat(100))
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }))
    const pasted = caretVisible()
    edit('insertLineBreak')
    const blank = visible(field.lastChild.getBoundingClientRect())
    edit('insertText', 'x')
    const typed = caretVisible()
    selection.collapse(field.firstChild, 100)
    document.dispatchEvent(new Event('selectionchange'))
    edit('insertLineBreak')
    const middle = caretVisible()
    field.scrollTop = field.scrollHeight
    edit('historyUndo')
    const undone = caretVisible()
    field.scrollTop = field.scrollHeight
    edit('historyRedo')
    return { pasted, blank, typed, middle, undone, redone: caretVisible() }
  })()`)

    expect(visibility).toEqual({
      pasted: true,
      blank: true,
      typed: true,
      middle: true,
      undone: true,
      redone: true,
    })
  })

  test('inserts a dragged reference at the caret as one mention and undoes it in one step', async ({
    page,
  }) => {
    await open(page, { body: '<body data-drop>' })

    const dropped = await page.evaluate(`(() => {
    const source = document.createElement('button')
    source.draggable = true
    source.dataset.dragReference = JSON.stringify({ _tag: 'File', path: '/work/src/b.ts' })
    document.body.append(source)
    const field = document.querySelector('[role=textbox]')
    const zone = document.querySelector('[data-image-drop]')
    field.focus()
    getSelection().selectAllChildren(field)
    getSelection().collapseToEnd()
    document.dispatchEvent(new Event('selectionchange'))
    const dataTransfer = new DataTransfer()
    const fire = (node, type) =>
      node.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }))
    fire(source, 'dragstart')
    const refused = fire(zone.querySelector('h1'), 'dragover')
    const lit = zone.hasAttribute('data-reference-over')
    fire(zone.querySelector('h1'), 'drop')
    const chip = [...field.querySelectorAll('[data-reference]')].at(-1)
    return {
      refused,
      lit,
      unlit: !zone.hasAttribute('data-reference-over'),
      text: field.textContent,
      kind: chip.dataset.reference,
      title: chip.textContent,
    }
  })()`)

    expect(dropped).toEqual({
      refused: false,
      lit: true,
      unlit: true,
      text: 'Check a.ts 678 b.ts ',
      kind: 'file',
      title: 'b.ts',
    })

    await page.evaluate(`document.querySelector('[role=textbox]').dispatchEvent(
    new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true })
  )`)

    expect(await page.locator('[role=textbox]').textContent()).toBe('Check a.ts 678')
  })

  test('drops a reference at the active end of a backward selection', async ({ page }) => {
    await open(page, { body: '<body data-drop>' })

    const text = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    field.focus()
    getSelection().selectAllChildren(field)
    getSelection().collapseToEnd()
    getSelection().modify('extend', 'backward', 'character')
    getSelection().modify('extend', 'backward', 'character')
    document.dispatchEvent(new Event('selectionchange'))
    ${dropFile}
    return field.textContent
  })()`)

    expect(text).toBe('Check a.ts 6 b.ts 78')
  })

  test('waits for an open composition before it inserts a dropped reference', async ({ page }) => {
    await open(page, { body: '<body data-drop>' })

    const seen = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    field.focus()
    getSelection().selectAllChildren(field)
    getSelection().collapseToEnd()
    document.dispatchEvent(new Event('selectionchange'))
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    const texts = document.createTreeWalker(field, NodeFilter.SHOW_TEXT)
    let typed
    while (texts.nextNode()) {
      if (texts.currentNode.data.includes('678')) typed = texts.currentNode
    }
    typed.appendData('é')
    ${dropFile}
    const during = field.textContent
    field.dispatchEvent(new CompositionEvent('compositionend', { data: 'é', bubbles: true }))
    return { during, after: field.textContent }
  })()`)

    expect(seen).toEqual({ during: 'Check a.ts 678é', after: 'Check a.ts 678é b.ts ' })
  })
})

test.describe('360 by 600', () => {
  test.use({ viewport: { width: 360, height: 600 } })

  test('pastes a reference as one undoable chip and copies it back as a reference', async ({
    page,
  }) => {
    await open(page, { head: '<title>Chip editor</title>' })

    const result = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    const chips = () => [...field.querySelectorAll('.mention-chip')].map((chip) => chip.textContent)
    const read = () => [field.textContent.replaceAll('\\u200b', ''), chips()]
    const clipboard = (type, text) => {
      const clipboardData = new DataTransfer()
      if (text !== undefined) clipboardData.setData('text/plain', text)
      field.dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }))
      return clipboardData.getData('text/plain')
    }
    field.focus()
    getSelection().selectAllChildren(field)
    getSelection().collapseToEnd()
    document.dispatchEvent(new Event('selectionchange'))
    const before = read()
    clipboard('paste', '\\r\\n(🚀[[thread:plan]]) [[thread:gone]]')
    const pasted = read()
    getSelection().selectAllChildren(field)
    document.dispatchEvent(new Event('selectionchange'))
    const copied = clipboard('copy')
    field.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'historyUndo', bubbles: true, cancelable: true
    }))
    const undone = read()
    return { pasted, copied, restored: JSON.stringify(undone) === JSON.stringify(before) }
  })()`)

    expect(result).toEqual({
      pasted: ['Check a.ts 678\n(🚀Release plan) [[thread:gone]]', ['a.ts', 'Release plan']],
      copied: 'Check @src/a.ts 678\n(🚀[[thread:plan]]) [[thread:gone]]',
      restored: true,
    })
  })

  test('never undoes a project change into the chips of the project before it', async ({
    page,
  }) => {
    await open(page, { head: '<title>Chip editor</title>' })

    const result = await page.evaluate(`(async () => {${fieldTools}
    paste('[[thread:plan]] and [[group:ship]]')
    await settled()
    const pasted = chips()
    press('Move project')
    await settled()
    edit('historyUndo')
    await settled()
    const undone = [field.textContent.replaceAll('\\u200b', ''), chips()]
    edit('historyRedo')
    edit('insertText', ' now')
    await settled()
    edit('historyUndo')
    return { pasted, undone, typing: field.textContent, after: chips() }
  })()`)

    expect(result).toEqual({
      pasted: ['Release plan', 'Shipping'],
      undone: ['@Release plan and @Shipping', []],
      typing: '@Release plan and @Shipping',
      after: [],
    })
  })

  test('never undoes into a project that was left and opened again without an edit', async ({
    page,
  }) => {
    await open(page, { head: '<title>Chip editor</title>' })

    const result = await page.evaluate(`(async () => {${fieldTools}
    press('Remove mention')
    await settled()
    const before = field.textContent
    press('Move project')
    await settled()
    press('Move back')
    await settled()
    edit('historyUndo')
    await settled()
    return [chips(), field.textContent === before]
  })()`)

    expect(result).toEqual([[], true])
  })

  test('shows the icon of the group on its chip', async ({ page }) => {
    await open(page, { head: '<title>Chip editor</title>' })

    const path = await page.evaluate(`(() => {${fieldTools}
    paste('[[group:ship]]')
    return field.querySelector('.mention-chip path').getAttribute('d')
  })()`)

    expect(path).toBe('M13 3 5 13.5h6L11 21l8-10.5h-6L13 3Z')
  })

  test('says that a paste was cut when a chip did not fit below the limit, until the next edit', async ({
    page,
  }) => {
    await open(page, { head: '<title>Chip editor</title>' })

    const notices = await page.evaluate(`(async () => {${fieldTools}
    const notice = () => document.querySelector('[role=alert]')?.textContent ?? null
    paste('a'.repeat(9990))
    await settled()
    const full = notice()
    paste('[[thread:plan]]')
    await settled()
    const cut = [notice(), field.textContent.replaceAll('\\u200b', '').length]
    edit('insertText', 'b')
    await settled()
    return { full, cut, typed: notice() }
  })()`)

    expect(notices).toEqual({
      full: null,
      cut: ['Messages are limited to 10,000 characters. Text beyond that is not added.', 9990],
      typed: null,
    })
  })

  test('swallows a held Enter and a held Tab, but lets a Tab held from elsewhere pass', async ({
    page,
  }) => {
    await open(page, { head: '<title>Chip editor</title>' })

    const passed = await page.evaluate(`(() => {${fieldTools}
    let submissions = 0
    document.addEventListener('submitted', () => { submissions += 1 })
    const enter = kept('Enter', { repeat: true })
    const line = kept('Enter', { repeat: true, shiftKey: true })
    kept('Tab')
    const tab = kept('Tab', { repeat: true })
    field.blur()
    field.focus()
    return { enter, line, tab, traversing: kept('Tab', { repeat: true }), submissions }
  })()`)

    expect(passed).toEqual({
      enter: false,
      line: true,
      tab: false,
      traversing: true,
      submissions: 0,
    })
  })

  for (const target of ['h1', '[role=textbox]']) {
    test(`places an image dropped on ${target} at the text caret, not under the pointer`, async ({
      page,
    }) => {
      await open(page, {
        head: '<title>Chip editor</title>',
        body: '<body data-drop>',
      })

      const submission = await page.evaluate(`new Promise((resolve) => {
      document.addEventListener('submitted', ({ detail }) => resolve({
        focused,
        text: detail.message.text,
        mentions: detail.message.mentions.map(({ start, end, target }) => [start, end, target._tag])
      }), { once: true })
      const field = document.querySelector('[role=textbox]')
      field.focus()
      getSelection().setBaseAndExtent(field.firstChild, '${target}' === 'h1' ? 5 : 1, field.firstChild, 3)
      document.dispatchEvent(new Event('selectionchange'))
      field.blur()
      const box = field.getBoundingClientRect()
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(['image'], 'shot.png', { type: 'image/png' }))
      document.querySelector('${target}').dispatchEvent(new DragEvent('drop', {
        dataTransfer, bubbles: true, cancelable: true, clientX: box.right - 2, clientY: box.bottom - 2
      }))
      const focused = document.activeElement === field
      document.querySelector('button[type=submit]').click()
    })`)

      expect(submission).toEqual({
        focused: true,
        text: 'Che shot.png ck @src/a.ts 678',
        mentions: [
          [4, 12, 'Image'],
          [16, 25, 'File'],
        ],
      })
    })
  }

  for (const { action, submit } of [
    {
      action: 'Enter',
      submit:
        "field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))",
    },
    { action: 'Send', submit: "document.querySelector('button[type=submit]').click()" },
  ]) {
    test(`includes the last edit and its mention when ${action} immediately follows input`, async ({
      page,
    }) => {
      await open(page, { head: '<title>Chip editor</title>' })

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
    })
  }
})
