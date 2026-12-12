import { beforeAll, expect, test } from 'bun:test'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./Conversation.window.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing conversation fixture bundle')
  }

  const css = await Promise.all(
    ['tokens', 'styles'].map((name) =>
      Bun.file(new URL(`../../${name}.css`, import.meta.url)).text(),
    ),
  )

  fixture = `(() => {
    const style = document.createElement('style')
    style.textContent = ${JSON.stringify(css.join('\n'))} + 'main.sheet { height: 100dvh; }'
    document.head.append(style);
    ${await bundle.text()}
  })()`
})

const waitFor = (page: Bun.WebView, condition: string) =>
  page.evaluate(`new Promise((resolve) => {
    const deadline = performance.now() + 3000
    const check = () => {
      if (${condition}) resolve(true)
      else if (performance.now() >= deadline) resolve(false)
      else requestAnimationFrame(check)
    }
    check()
  })`)

test('aligns the chosen turn after tall preceding replies are measured with reduced motion', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await page.navigate('data:text/html,<title>Reduced motion</title><body data-tall>')

  await page.cdp('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  })

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.previous = () => timeline.querySelector('[data-turn="41"]')
    window.target = () => timeline.querySelector('[data-turn="43"]')
    window.dash = document.querySelector('[aria-label="Task 21"]')
    window.aligned = () => target() && Math.abs(
      target().getBoundingClientRect().top - timeline.getBoundingClientRect().top -
      parseFloat(getComputedStyle(target()).scrollMarginBlockStart)
    ) < 1
  })()`)

  expect(await waitFor(page, 'timeline.scrollTop > 0 && !target()')).toBe(true)

  await page.click('[aria-label="Task 21"]')

  expect(await waitFor(page, 'previous() && aligned() && dash.ariaCurrent === "true"')).toBe(true)
})

test('keeps the reading position when a mounted reply above it wraps onto more lines', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await page.navigate('data:text/html,<title>Reflow</title>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.turns = () => [...timeline.querySelectorAll('[data-history-window] [data-turn]')]
    window.line = timeline.getBoundingClientRect().top
    timeline.scrollTop = timeline.scrollHeight / 2
  })()`)

  expect(
    await waitFor(
      page,
      'turns().some(row => row.getBoundingClientRect().top <= line && row.getBoundingClientRect().bottom > line)',
    ),
  ).toBe(true)

  await page.evaluate(`(() => {
    window.reading = turns().find(row => row.getBoundingClientRect().bottom > line)
    window.offset = reading.getBoundingClientRect().top
    window.above = reading.previousElementSibling.querySelector('.message-assistant')
    window.heightBefore = above.offsetHeight
    above.style.width = '48px'
  })()`)

  expect(
    await waitFor(
      page,
      'above.offsetHeight > heightBefore && Math.abs(reading.getBoundingClientRect().top - offset) < 1',
    ),
  ).toBe(true)
})

test('keeps an expanded recent thought through both work range changes', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Range</title><body data-count="54" data-thoughts>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.rangeButton = document.querySelector('.work-range')
    rangeButton.click()
  })()`)

  expect(
    await waitFor(
      page,
      'rangeButton.ariaExpanded === "false" && document.querySelector(".thought-fold")',
    ),
  ).toBe(true)

  await page.evaluate(`(() => {
    window.fold = document.querySelector('.thought-fold')
    fold.click()
  })()`)

  expect(await waitFor(page, 'fold.ariaExpanded === "true"')).toBe(true)

  await page.evaluate('rangeButton.click()')

  expect(
    await waitFor(
      page,
      'rangeButton.ariaExpanded === "true" && document.querySelector(".work-steps-full [aria-setsize]")',
    ),
  ).toBe(true)

  expect(await page.evaluate('fold.isConnected && fold.ariaExpanded')).toBe('true')

  await page.evaluate('rangeButton.click()')

  expect(await waitFor(page, 'rangeButton.ariaExpanded === "false"')).toBe(true)

  expect(await page.evaluate('fold.isConnected && fold.ariaExpanded')).toBe('true')
})

test('keeps the focused thought when an append starts windowing the 49th step', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Append</title><body data-count="48" data-middle>')

  await page.evaluate(fixture)

  await page.evaluate('window.list = document.querySelector(".work-steps-full")')

  expect(
    await waitFor(page, 'list.childElementCount === 48 && list.querySelector(".thought-fold")'),
  ).toBe(true)

  await page.evaluate(`(() => {
    window.fold = list.querySelector('.thought-fold')
    fold.focus({ preventScroll: true })
    document.querySelector('#append').click()
  })()`)

  expect(
    await waitFor(page, 'list.textContent.includes("Step 49") && list.childElementCount < 49'),
  ).toBe(true)

  expect(await page.evaluate('document.activeElement === fold')).toBe(true)
})

test('removes virtual gaps and set positions when the full list shrinks to 48 steps', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Shrink</title><body data-count="49">')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.list = document.querySelector('.work-steps-full')
    list.scrollTop = list.scrollHeight / 2
  })()`)

  expect(
    await waitFor(page, 'list.textContent.includes("file-26.ts") && list.childElementCount < 49'),
  ).toBe(true)

  await page.evaluate('document.querySelector("#remove").click()')

  expect(await waitFor(page, 'list.childElementCount === 48')).toBe(true)

  expect(
    await page.evaluate(`[...list.children].every((row, index) =>
    index === 0 || row.offsetTop === list.children[index - 1].offsetTop + list.children[index - 1].offsetHeight
  )`),
  ).toBe(true)

  expect(await page.evaluate('list.querySelector("[aria-posinset], [aria-setsize]")')).toBeNull()
})

test('finds the first Tab stop past batches of short thoughts without scrolling', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>First thought</title><body data-middle>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.list = document.querySelector('.work-steps-full')
    list.focus()
  })()`)

  expect(await waitFor(page, 'list.querySelector(".thought-fold")')).toBe(true)

  expect(await page.evaluate('list.scrollTop')).toBe(0)

  await page.press('Tab')

  expect(
    await page.evaluate('document.activeElement === list.querySelector(".thought-fold")'),
  ).toBe(true)

  expect(await page.evaluate('list.childElementCount')).toBeLessThan(50)
})

test('tabs in both directions through sparse thought controls without mounting every work step', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Thoughts</title><body data-thoughts>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.list = document.querySelector('.work-steps-full')
    window.thought = position => list.querySelector('[aria-posinset="' + position + '"] .thought-fold')
    window.focused = position => document.activeElement === thought(position)
  })()`)

  expect(await waitFor(page, 'thought(1)')).toBe(true)

  await page.evaluate('thought(1).focus()')

  await page.press('Tab')

  expect(await waitFor(page, 'focused(51)')).toBe(true)

  await page.press('Enter')

  expect(await waitFor(page, 'thought(51).ariaExpanded === "true"')).toBe(true)

  await page.press('Tab')

  expect(await waitFor(page, 'focused(101)')).toBe(true)

  await page.press('Tab', { modifiers: ['Shift'] })

  expect(await waitFor(page, 'focused(51) && thought(51).ariaExpanded === "true"')).toBe(true)

  expect(await page.evaluate('list.childElementCount')).toBeLessThan(50)
})

test('keeps an explicit work expansion when a new prompt moves the block into history', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>New prompt</title><body data-completed>')

  await page.evaluate(fixture)

  await page.evaluate('document.querySelector(".turn-latest .work-summary").click()')

  expect(await waitFor(page, 'document.querySelector(".turn-latest .work-steps-full")')).toBe(true)

  await page.evaluate('document.querySelector("#prompt").click()')

  const block = 'document.querySelector(\'[data-history-window] [data-turn="601"] .work-summary\')'

  expect(await waitFor(page, block)).toBe(true)

  expect(await page.evaluate(`${block}.ariaExpanded`)).toBe('true')

  await page.evaluate(`${block}.click()`)

  expect(await waitFor(page, `${block}.ariaExpanded === "false"`)).toBe(true)
})

test('keeps an expanded historical work block open when scrolled away and back without focus', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Expansion</title><body data-worker>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.worker = document.querySelector('.timeline')
    window.summary = () => [...worker.querySelectorAll('.work-summary')].find(node => {
      const { top, bottom } = node.getBoundingClientRect()
      return top > 40 && bottom < worker.clientHeight - 40
    })
    window.middle = () => worker.scrollTop = (worker.scrollHeight - worker.clientHeight) / 2
    middle()
  })()`)

  expect(await waitFor(page, 'summary()')).toBe(true)

  await page.evaluate('summary().click()')

  expect(await waitFor(page, 'summary().ariaExpanded === "true"')).toBe(true)

  await page.evaluate('worker.focus({ preventScroll: true })')

  await page.evaluate('worker.scrollTop = worker.scrollHeight')

  expect(
    await waitFor(
      page,
      'worker.textContent.includes("source-293.ts") && !worker.textContent.includes("source-143.ts")',
    ),
  ).toBe(true)

  await page.evaluate('middle()')

  expect(await waitFor(page, 'worker.textContent.includes("source-143.ts") && summary()')).toBe(
    true,
  )

  expect(await page.evaluate('summary().ariaExpanded')).toBe('true')

  expect(await page.evaluate('worker.textContent.includes("history-151-b.ts")')).toBe(true)
})

test('reaches an unmounted turn from the rail, then returns to live work without mounting the full history', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await page.navigate('data:text/html,<title>History</title>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.jump = document.querySelector('.jump-latest')
    window.rail = document.querySelector('.turn-navigator')
    window.atEnd = node => node.scrollHeight - node.clientHeight - node.scrollTop < 1
    window.target = () => timeline.querySelector('[data-turn="301"]')
    window.pick = () => rail.querySelector('[aria-label="Task 150"]')
    window.atTarget = () => target() && Math.abs(
      target().getBoundingClientRect().top - timeline.getBoundingClientRect().top -
      parseFloat(getComputedStyle(target()).scrollMarginBlockStart)
    ) < 1
  })()`)

  expect(await waitFor(page, 'atEnd(timeline) && jump.inert')).toBe(true)

  expect(await page.evaluate("timeline.querySelectorAll('.message').length")).toBeLessThan(80)

  expect(await page.evaluate("rail.querySelectorAll('button').length")).toBeLessThan(200)

  expect(await page.evaluate('target()')).toBeNull()

  await page.evaluate('rail.scrollTop = (rail.scrollHeight - rail.clientHeight) / 2')

  expect(await waitFor(page, 'pick() !== null')).toBe(true)

  await page.evaluate('pick().click()')

  expect(await waitFor(page, 'atTarget() && !jump.inert && pick()?.ariaCurrent === "true"')).toBe(
    true,
  )

  expect(await page.evaluate("target().querySelector('strong').textContent")).toBe('Reply 150')

  await page.evaluate("document.querySelector('#append').click()")

  expect(await waitFor(page, "jump.querySelector('[data-unseen]')")).toBe(true)

  await page.evaluate("jump.querySelector('button').click()")

  expect(await waitFor(page, 'atEnd(timeline) && jump.inert')).toBe(true)

  expect(await page.evaluate("timeline.querySelectorAll('.message').length")).toBeLessThan(80)
})

test('scrolls full work on a narrow sheet, follows an append at the bottom and leaves a reader in place', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Steps</title>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.list = document.querySelector('.work-steps-full')
    window.append = document.querySelector('#append')
    window.atEnd = () => list.scrollHeight - list.clientHeight - list.scrollTop < 1
    list.scrollTop = list.scrollHeight
  })()`)

  expect(await waitFor(page, 'atEnd() && list.textContent.includes("file-147.ts")')).toBe(true)

  expect(await page.evaluate('list.childElementCount')).toBeLessThan(50)

  await page.evaluate('append.click()')

  expect(await waitFor(page, 'atEnd() && list.textContent.includes("file-150.ts")')).toBe(true)

  await page.evaluate('list.scrollTop = list.scrollHeight / 2')

  expect(await waitFor(page, 'list.textContent.includes("file-76.ts")')).toBe(true)

  const position = await page.evaluate('list.scrollTop')

  await page.evaluate('append.click()')

  expect(await waitFor(page, 'list.textContent.includes("file-151.ts")')).toBe(true)

  expect(await page.evaluate('list.scrollTop')).toBe(position)
})

test('keeps the middle of a work-only worker history reachable by scrolling without the turn rail', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Worker</title><body data-worker>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.worker = document.querySelector('[aria-label="Worker conversation"]')
    window.visible = (file) => [...worker.querySelectorAll('.step-target')].some(node => {
      const { top, bottom } = node.getBoundingClientRect()
      return node.textContent === file && top > 40 && bottom < worker.clientHeight - 40
    })
  })()`)

  expect(
    await waitFor(page, 'worker.scrollTop + worker.clientHeight >= worker.scrollHeight - 1'),
  ).toBe(true)

  expect(await page.evaluate('worker.textContent.includes("source-150.ts")')).toBe(false)

  await page.evaluate('worker.scrollTop = (worker.scrollHeight - worker.clientHeight) / 2')

  expect(await waitFor(page, 'visible("source-150.ts")')).toBe(true)

  expect(await page.evaluate('worker.querySelectorAll(".step-target").length')).toBeLessThan(100)
})
