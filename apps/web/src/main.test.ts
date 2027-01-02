import { afterAll, beforeAll, expect, test } from 'bun:test'

import { pairedEnvironment, pairingResponse } from './access.fixture.ts'
import { sharedBrowserPage, waitFor } from './browser.test-utils.ts'

let server: Bun.Server<undefined>
const openPage = sharedBrowserPage()

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [
      Bun.fileURLToPath(import.meta.resolve('./main.ts')),
      Bun.fileURLToPath(import.meta.resolve('./new-chat-storage.fixture.ts')),
    ],
    target: 'browser',
  })

  const bundle = build.outputs.find((output) => output.path.endsWith('/main.js'))

  const access = build.outputs.find((output) =>
    output.path.endsWith('/new-chat-storage.fixture.js'),
  )

  if (!bundle || !access) {
    throw new Error('Missing browser entry bundle')
  }

  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: {
      '/': new Response('<div id="app"></div>', { headers: { 'Content-Type': 'text/html' } }),
      '/appearance': new Response(
        '<link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/styles.css"><div id="app"></div>',
        { headers: { 'Content-Type': 'text/html' } },
      ),
      '/tokens.css': new Response(Bun.file(new URL('./tokens.css', import.meta.url))),
      '/styles.css': new Response(Bun.file(new URL('./styles.css', import.meta.url))),
      '/locked': new Response('Locked'),
      '/pair': new Response(
        '<p id="pairing" hidden></p><script type="module" src="/main.js"></script>',
        {
          headers: { 'Content-Type': 'text/html' },
        },
      ),
      '/session': pairingResponse,
      '/main.js': new Response(bundle, { headers: { 'Content-Type': 'text/javascript' } }),
      '/access.js': new Response(access, { headers: { 'Content-Type': 'text/javascript' } }),
    },
  })
})

afterAll(() => server.stop(true))

const sessionTab = async (action: string, paired = true) => {
  const page = await openPage()

  await page.navigate(server.url.href)

  await page.evaluate('localStorage.clear()')

  return await page.evaluate(`(async () => {
    const session = 'harness/session'
    const draft = 'harness/new-chat-draft'
    if (${paired}) localStorage.setItem(session, 'first')
    else localStorage.removeItem(session)
    const tab = document.createElement('iframe')
    document.body.append(tab)
    const ready = new Promise(resolve =>
      window.addEventListener('opened', event => resolve(event.detail), { once: true }))
    const script = tab.contentDocument.createElement('script')
    script.type = 'module'
    script.textContent = "import {openTab} from '/access.js'; window.openTab = openTab; parent.dispatchEvent(new CustomEvent('opened', {detail: openTab()}))"
    tab.contentDocument.body.append(script)
    const access = await ready
    const failureOf = operation => {
      try {
        operation()
      } catch (error) {
        return error.name
      }
    }
    const locked = new Promise(resolve => {
      tab.onload = () => resolve(tab.contentWindow.location.pathname)
    })
    const upgrade = () => new Promise(resolve => {
      tab.onload = () => {
        if (tab.contentWindow.location.pathname === '/') resolve()
      }
      tab.src = '/pair#token=upgrade'
    })
    ${action}
  })()`)
}

test('reopening an incompatible stored protocol locks the tab without exposing a token', async () => {
  const result = await sessionTab(`
    tab.contentWindow.localStorage.setItem(session, JSON.stringify({
      session: '1893456000000.v1.' + 'b'.repeat(43), workspace: 'bound',
      environment: ${JSON.stringify({ ...pairedEnvironment, protocol: 2 })}
    }))
    const reopened = tab.contentWindow.openTab()
    return [reopened.target.token === undefined, reopened.signal.aborted, await locked]
  `)

  expect(result).toEqual([true, true, '/locked'])
})

test('upgrading a pairing moves pending drafts once without overwriting newer drafts', async () => {
  const result = await sessionTab(`
    const { openTab } = tab.contentWindow
    await openTab('newer', 'bound').save('Newer')
    const old = openTab('1893456000000.' + 'a'.repeat(43), 'legacy')
    await old.save('Older')
    await old.queue('Pending')
    await upgrade()
    const current = (await import('/access.js')).openTab()
    const [restored] = await current.loadThreads()
    return [(await current.load())?.message.text, restored?.submitted?.text, restored?.pending,
      Object.keys(localStorage).filter(key => key.startsWith('harness/workspace/legacy/'))]
  `)

  expect(result).toEqual(['Newer', 'Pending', true, []])
})

test.each([
  ['foreign', "await openTab(legacy, 'other').save('Other')"],
  [
    'bound',
    `store.setItem(session, JSON.stringify({
      session: legacy, workspace: 'legacy', environment: ${JSON.stringify(pairedEnvironment)}
    }))`,
  ],
  ['malformed', "openTab('broken', 'legacy')"],
  [
    'locked',
    `openTab(legacy, 'other').lock()
    await locked`,
  ],
])('an upgrade ignores a %s pairing', async (_, change) => {
  const result = await sessionTab(`
    const { openTab, localStorage: store } = tab.contentWindow
    const legacy = '1893456000000.' + 'a'.repeat(43)
    await openTab(legacy, 'legacy').save('Private')
    ${change}
    await upgrade()
    return (await import('/access.js')).openTab().load()
  `)

  expect(result).toBeNull()
})

test('sending an older draft cannot remove a newer version saved in another tab', async () => {
  const result = await sessionTab(`
    const { openTab } = await import('/access.js')
    const newer = openTab()
    await newer.save('Older draft')
    const restored = await access.load()
    const pending = await navigator.locks.request(draft, async () => {
      const saving = newer.save('Newer draft')
      const first = await navigator.locks.query()
      const clearing = access.save(null)
      const second = await tab.contentWindow.navigator.locks.query()
      const counts = [first, second].map(({ pending }) => pending.filter(lock => lock.name === draft).length)
      return { counts, saving, clearing }
    })
    await Promise.all([pending.saving, pending.clearing])
    const kept = await openTab().load()
    await newer.save(null)
    return [restored.message.text, pending.counts, kept?.message.text, await openTab().load()]
  `)

  expect(result).toEqual(['Older draft', [1, 2], 'Newer draft', null])
})

test('checks ownership separately when clearing group and ordinary drafts across tabs', async () => {
  const result = await sessionTab(`
    const { openTab } = await import('/access.js')
    const other = openTab()
    const one = { project: '/atlas', group: 'one' }
    const two = { project: '/atlas', group: 'two' }
    await other.save('Older', one)
    await access.loadGroups()
    await access.save('Second', two)
    await access.save('Normal')
    await other.save('Newer', one)
    await access.save('', one)
    await access.save('', two)
    await access.save(null)
    return [(await other.loadGroups()).map(d => d.message.text), await other.load()]
  `)

  expect(result).toEqual([['Newer'], null])
})

test('reports a discard that keeps a newer group draft from another tab, even when retried', async () => {
  const result = await sessionTab(`
    const { openTab } = await import('/access.js')
    const other = openTab()
    const group = { project: '/atlas', group: 'one' }
    await other.save('Older', group)
    await access.loadGroups()
    await other.save('Newer', group)
    const refused = [await access.discard(group), await access.discard(group)]
    const kept = (await other.loadGroups()).map(d => d.message.text)
    return [refused, kept, await other.discard(group), await other.loadGroups()]
  `)

  expect(result).toEqual([['NewerKept', 'NewerKept'], ['Newer'], 'Discarded', []])
})

test('rejects a pending save before the other tab receives the session removal', async () => {
  const result = await sessionTab(`
    access.storage.setItem(draft, 'first prompt')
    const saved = localStorage.getItem(draft)
    localStorage.removeItem(session)
    localStorage.removeItem(draft)
    const failure = failureOf(() => access.storage.setItem(draft, 'pending prompt'))
    return [saved, failure, await locked, localStorage.getItem(draft)]
  `)

  expect(result).toEqual(['first prompt', 'InvalidStateError', '/locked', null])
})

test('cleans up after an in-flight draft write without removing preferences', async () => {
  const result = await sessionTab(`
    localStorage.setItem('harness/preferences', 'kept')
    localStorage.setItem('harness/drafts/thread', 'thread prompt')
    const queued = await navigator.locks.request(draft, async () => {
      access.lock()
      const { pending } = await tab.contentWindow.navigator.locks.query()
      localStorage.setItem(draft, 'pending prompt')
      return [pending.some(lock => lock.name === draft), access.signal.aborted]
    })
    return [queued, await locked, localStorage.getItem(session), localStorage.getItem(draft),
      localStorage.getItem('harness/drafts/thread'), localStorage.getItem('harness/preferences')]
  `)

  expect(result).toEqual([[true, true], '/locked', null, null, null, 'kept'])
})

test('a delayed lock leaves a replacement pairing and its draft intact', async () => {
  const result = await sessionTab(`
    await navigator.locks.request(draft, () => {
      access.lock()
      tab.contentWindow.localStorage.setItem(session, 'second')
      localStorage.setItem(draft, 'second prompt')
    })
    return [await locked, localStorage.getItem(session), localStorage.getItem(draft)]
  `)

  expect(result).toEqual(['/locked', 'second', 'second prompt'])
})

test('a tokenless tab can save but cannot delete the draft of a newly paired session', async () => {
  const result = await sessionTab(
    `
    access.storage.setItem(draft, 'preview prompt')
    const saved = localStorage.getItem(draft)
    localStorage.setItem(session, 'paired')
    localStorage.setItem(draft, 'paired prompt')
    const failure = failureOf(() => access.storage.removeItem(draft))
    return [saved, failure, await locked, localStorage.getItem(draft)]
  `,
    false,
  )

  expect(result).toEqual(['preview prompt', 'InvalidStateError', '/locked', 'paired prompt'])
})

test('follows live changes to system glass and motion without losing accent or opacity', async () => {
  const page = await openPage()

  const media = (dark: boolean, reduce = false) =>
    page.cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' },
        { name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' },
      ],
    })

  const transparent = () =>
    page.evaluate(`['.shell', 'main.sheet'].map(selector =>
    getComputedStyle(document.querySelector(selector)).backgroundColor === 'rgba(0, 0, 0, 0)')`)

  await media(false)

  await page.navigate(new URL('/appearance', server.url).href)

  await page.evaluate(`(async () => {
    localStorage.clear()
    localStorage.setItem('harness/preferences', JSON.stringify({
      theme: 'System', systemNotifications: false, completionSound: 'None', accent: 'Purple', windowOpacity: 74,
    }))
    await import('/main.js')
  })()`)

  expect(await waitFor(page, "document.querySelector('main') !== null")).toBe(true)

  expect(await transparent()).toEqual([true, false])

  await media(true)

  expect(
    await waitFor(
      page,
      "document.documentElement.matches('[data-glass]:not([data-reduced-motion])')",
    ),
  ).toBe(true)

  await media(true, true)

  expect(
    await waitFor(page, "document.documentElement.matches('[data-glass][data-reduced-motion]')"),
  ).toBe(true)

  expect(await transparent()).toEqual([false, true])

  expect(
    await page.evaluate(`(() => {
    const bubble = document.createElement('div')
    bubble.className = 'message-user'
    bubble.style.setProperty('--theme-message-surface', '#ffffff')
    bubble.style.setProperty('--theme-message-foreground', '#000000')
    document.querySelector('main.sheet').append(bubble)
    const style = getComputedStyle(bubble)
    const pair = [style.backgroundColor,style.color]
    bubble.remove()
    return pair
  })()`),
  ).toEqual(['rgb(255, 255, 255)', 'rgb(0, 0, 0)'])

  expect(
    await page.evaluate(`(() => {
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.fillStyle = getComputedStyle(document.querySelector('.shell')).backgroundColor
    ctx.fillRect(0, 0, 1, 1)
    return ctx.getImageData(0, 0, 1, 1).data[3]
  })()`),
  ).toBe(189)

  await media(true)

  expect(
    await waitFor(
      page,
      "document.documentElement.matches('[data-glass]:not([data-reduced-motion])')",
    ),
  ).toBe(true)

  await media(false)

  expect(
    await waitFor(
      page,
      "document.documentElement.matches(':not([data-glass], [data-reduced-motion])')",
    ),
  ).toBe(true)

  expect(await transparent()).toEqual([true, false])

  expect(
    await page.evaluate(`['--window-opacity', '--ink-primary', '--control-primary', '--theme-sidebar-selection', '--status-running'].map(
    name => document.documentElement.style.getPropertyValue(name))`),
  ).toEqual(['74%', 'light-dark(#8e4ec6, #8e4ec6)', 'light-dark(#8e4ec6, #8e4ec6)', '', ''])
})

test('restores the local wallpaper after the first paint without a workspace snapshot', async () => {
  const page = await openPage(360)

  await page.navigate(server.url.href)

  await page.evaluate('localStorage.clear()')

  const restored = await page.evaluate(`new Promise((resolve, reject) => {
    localStorage.setItem('harness/background-image', document.createElement('canvas').toDataURL('image/jpeg'))
    let deadline = Infinity
    let mountedFrames = 0
    const check = () => {
      const sheet = document.querySelector('main')
      const wallpaper = document.querySelector('.window-wallpaper')
      if (wallpaper?.style.getPropertyValue('--backdrop-image')) {
        return resolve(mountedFrames >= 2 && !sheet.querySelector('.backdrop'))
      }
      if (performance.now() > deadline) return resolve(false)
      if (sheet && mountedFrames++ === 0) deadline = performance.now() + 3000
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
    import('/main.js').catch(reject)
  })`)

  expect(restored).toBe(true)
})

test('direct pairing isolates pending drafts even when two databases share thread IDs', async () => {
  const page = await openPage()

  await page.navigate(server.url.href)

  await page.evaluate('localStorage.clear()')

  const result = await page.evaluate(`(async () => {
    const { openTab } = await import('/access.js')
    const first = openTab('first', 'workspace-a')
    await first.queue('Private')
    const renewed = openTab('renewed', 'workspace-a')
    const restored = await renewed.loadThreads()
    const other = openTab('second', 'workspace-b')
    const before = await other.loadThreads()
    await other.queue('Other')
    const late = await renewed.loadThreads()
    const after = await openTab().loadThreads()
    return [restored[0]?.submitted?.text, restored[0]?.pending, before, late, after.map(d => d.message.text)]
  })()`)

  expect(result).toEqual(['Private', true, [], [], ['Other']])
})

test('pairing isolates the same room in two workspaces and locking clears only the current draft', async () => {
  const result = await sessionTab(`
    const { openTab } = tab.contentWindow
    const key = 'harness/room-drafts/["/work","release"]'
    openTab('first', 'workspace-a').storage.setItem(key, 'Private')
    const other = openTab('second', 'workspace-b')
    const before = other.storage.getItem(key)
    other.storage.setItem(key, 'Other')
    const current = openTab('renewed', 'workspace-a')
    const restored = current.storage.getItem(key)
    current.lock()
    await locked
    const reopen = (await import('/access.js')).openTab
    return [before, restored, reopen('third', 'workspace-a').storage.getItem(key),
      reopen('fourth', 'workspace-b').storage.getItem(key)]
  `)

  expect(result).toEqual([null, 'Private', null, 'Other'])
})

test.each([
  ['fresh', 'Could not reach Harness.'],
  ['used', 'This link expired or was already used. Run harness open in a terminal for a new link.'],
])('explains a pairing response with a broken body for a %s code', async (code, message) => {
  const page = await openPage()

  await page.navigate(server.url.href)

  await page.navigate(new URL(`/pair#token=${code}`, server.url).href)

  expect(await waitFor(page, "!document.querySelector('#pairing').hidden")).toBe(true)

  expect(await page.evaluate("document.querySelector('#pairing').textContent")).toBe(message)
})

test('an explicit Off restores wallpaper transitions when the OS reduces motion', async () => {
  const page = await openPage()

  await page.cdp('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  })

  await page.navigate(new URL('/appearance', server.url).href)

  await page.evaluate(`(async () => {
    localStorage.clear()
    localStorage.setItem('harness/preferences', JSON.stringify({
      theme: 'Light', systemNotifications: false, completionSound: 'None', reduceMotion: 'Off',
    }))
    localStorage.setItem('harness/background-image', document.createElement('canvas').toDataURL('image/jpeg'))
    await import('/main.js')
  })()`)

  expect(await waitFor(page, "!!document.querySelector('main.sheet .backdrop-overlay')")).toBe(true)

  expect(
    await page.evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('main.sheet .backdrop-overlay'))
    return [style.transitionProperty, style.transitionDuration]
  })()`),
  ).toEqual(['opacity', '0.2s'])
})
