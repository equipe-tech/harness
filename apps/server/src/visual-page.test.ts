import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { sharedBrowserPage, waitFor } from '../../web/src/browser.test-utils.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'

const openPage = sharedBrowserPage()

const hostile = (target: string) => `<script>
  const attempt = async (name, run) => {
    try {
      return (await run()) ? [name] : []
    } catch {
      return []
    }
  }
  const loads = (tag, field, url) =>
    new Promise((resolve) => {
      const element = document.createElement(tag)
      element.onload = () => resolve(true)
      element.onerror = () => resolve(false)
      element[field] = url
      document.body.append(element)
    })
  const run = async () => {
    const reached = await Promise.all([
      attempt('fetch', () => fetch('${target}', { mode: 'no-cors' })),
      attempt('image', () => loads('img', 'src', '${target}')),
      attempt('script', () => loads('script', 'src', '${target}')),
      attempt('webrtc', () => new RTCPeerConnection()),
      attempt('webkit webrtc', () => new webkitRTCPeerConnection()),
      attempt('storage', () => localStorage),
      attempt('cookie', () => (document.cookie = 'a=b') && document.cookie),
      attempt('parent', () => parent.document),
      attempt('popup', () => window.open('${target}')),
      attempt('top', () => { top.location.href = '${target}'; return top.location.href }),
    ])
    parent.postMessage({ reached: reached.flat() }, '*')
    location.href = '${target}'
  }
  run()
</script>`

test('blocks the requests of a hostile page and keeps it away from the app and its storage', () =>
  Effect.gen(function* () {
    let requests = 0

    const outside = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch: () => {
            requests += 1

            return new Response('outside')
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )

    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    const { reached, address } = yield* Effect.promise(async () => {
      const page = await openPage(1280, 800)

      await page.navigate(new URL('/', url).href)

      const result = await page.evaluate<ReadonlyArray<string>>(`new Promise((resolve) => {
        const frame = document.createElement('iframe')
        addEventListener('message', ({ source, data }) => {
          if (source !== frame.contentWindow) return
          if (data._tag === 'Opened') {
            const html = ${JSON.stringify(hostile(outside.url.href))}
            source.postMessage({ _tag: 'Render', html }, '*')
          }
          if (data.reached) frame.addEventListener('load', () => resolve(data.reached))
        })
        frame.src = '/visual-page'
        document.body.append(frame)
      })`)

      return { reached: result, address: await page.evaluate<string>('location.origin') }
    })

    expect(reached).toEqual([])
    expect(requests).toBe(0)
    expect(address).toBe(url.origin)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('runs a page that declares the same short names as the script of the app', () =>
  Effect.gen(function* () {
    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    const names = Array.from({ length: 26 }, (_, index) => String.fromCodePoint(97 + index))
    const html = `<script>const ${names.map((name) => `${name} = 1`).join(', ')}; harness.answer('ran')</script>`

    const output = yield* Effect.promise(async () => {
      const page = await openPage(1280, 800)

      await page.navigate(new URL('/', url).href)

      return page.evaluate<string>(`new Promise((resolve) => {
        const frame = document.createElement('iframe')
        frame.sandbox = 'allow-scripts'
        addEventListener('message', ({ source, data }) => {
          if (source !== frame.contentWindow) return
          if (data._tag === 'Opened') source.postMessage({ _tag: 'Render', html: ${JSON.stringify(html)} }, '*')
          if (data._tag === 'Answered' || data._tag === 'Failed') resolve(data._tag)
        })
        frame.src = '/visual-page'
        document.body.append(frame)
      })`)
    })

    expect(output).toBe('Answered')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('draws a page and writes its answer into the question', () =>
  Effect.gen(function* () {
    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    const answered = yield* Effect.promise(async () => {
      const page = await openPage(1280, 800)

      await page.navigate(new URL('/?thread=case-limits', url).href)

      const drawn = await waitFor(
        page,
        "document.querySelector('.visual-page-box[data-status=Open]')?.clientHeight < 100",
        10_000,
      )

      const [x, y] = await page.evaluate<[number, number]>(`new Promise((resolve) => {
        let last = ''
        let still = 0
        const read = () => {
          const box = document.querySelector('.visual-page-box').getBoundingClientRect()
          const place = JSON.stringify(box)
          still = place === last ? still + 1 : 0
          last = place
          if (still > 20) resolve([box.x + box.width * 0.4, box.y + 32])
          else requestAnimationFrame(read)
        }
        read()
      })`)

      await page.click(x, y)

      await page.press('Home')

      await page.press('ArrowRight')

      const written = await waitFor(
        page,
        "document.querySelector('.question-field input').value === '2 threads at once, with 60k tokens per turn'",
      )

      return { drawn, written }
    })

    expect(answered).toEqual({ drawn: true, written: true })
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

const shownPreviews = `JSON.stringify(
  [...document.querySelectorAll('.option-previews > .option-preview')].flatMap((preview, index) =>
    !preview.inert && getComputedStyle(preview).opacity === '1' ? [index] : [],
  ),
)`

const drawnLayouts = (page: Bun.WebView) =>
  waitFor(
    page,
    `(() => {
      const frames = [...document.querySelectorAll('.option-previews .visual-page-box > iframe')]
      return frames.length === 3 && frames.every(({ style }) => parseInt(style.height) >= 460)
    })()`,
    20_000,
  )

const pointAt = async (page: Bun.WebView, option: number) => {
  const [x, y] = await page.evaluate<[number, number]>(`(() => {
    const { x, y, width, height } = document
      .querySelectorAll('.question-list > button')
      [${option}].getBoundingClientRect()
    return [x + width / 2, y + height / 2]
  })()`)

  await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

  return waitFor(page, `${shownPreviews} === '[${option}]'`)
}

const growPreview = (page: Bun.WebView, option: number) =>
  page.evaluate(`(() => {
    const filler = document.createElement('div')
    filler.style.height = '1600px'
    document.querySelectorAll('.option-previews > .option-preview')[${option}].append(filler)
  })()`)

test('keeps the options in place and the pages loaded while the pointer moves between options', () =>
  Effect.gen(function* () {
    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    const seen = yield* Effect.promise(async () => {
      const page = await openPage(1280, 1000)

      await page.navigate(new URL('/?thread=case-layouts', url).href)

      const drawn = await drawnLayouts(page)

      await page.evaluate(`new Promise((resolve) => {
        window.places = new Set()
        window.reloads = 0
        addEventListener('message', ({ data }) => {
          if (data._tag === 'Opened') window.reloads += 1
        })
        const read = () => {
          const options = [...document.querySelectorAll('.question-list > button')]
          window.places.add(options.map((option) => option.getBoundingClientRect().y).join())
          requestAnimationFrame(read)
          resolve()
        }
        requestAnimationFrame(() => requestAnimationFrame(read))
      })`)

      const shown = [await pointAt(page, 2), await pointAt(page, 1), await pointAt(page, 2)]

      await page.evaluate(`new Promise((resolve) => {
        let frames = 0
        const wait = () => ((frames += 1) > 20 ? resolve() : requestAnimationFrame(wait))
        wait()
      })`)

      return {
        drawn,
        shown,
        places: await page.evaluate<number>('window.places.size'),
        reloads: await page.evaluate<number>('window.reloads'),
      }
    })

    expect(seen).toEqual({ drawn: true, shown: [true, true, true], places: 1, reloads: 0 })
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('keeps the options and a short preview in view beside a much taller one', () =>
  Effect.gen(function* () {
    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    const seen = yield* Effect.promise(async () => {
      const narrow = await openPage(360, 780)

      await narrow.navigate(new URL('/?thread=case-layouts', url).href)

      await drawnLayouts(narrow)

      await growPreview(narrow, 2)

      const options = await narrow.evaluate<boolean>(`(() => {
        const body = document.querySelector('.question-body').getBoundingClientRect()
        const option = document.querySelector('.question-list > button').getBoundingClientRect()
        return option.top >= body.top && option.bottom <= body.bottom
      })()`)

      const wide = await openPage(1280, 800)

      await wide.navigate(new URL('/?thread=case-layouts', url).href)

      await drawnLayouts(wide)

      await wide.evaluate(
        'document.querySelector(\'[aria-label="Open the preview in the side panel"]\').click()',
      )

      await waitFor(wide, "document.querySelector('.preview-panel') !== null")

      await drawnLayouts(wide)

      await growPreview(wide, 2)

      await pointAt(wide, 2)

      const scrolled = await wide.evaluate<number>(`(() => {
        const panel = document.querySelector('.preview-panel')
        panel.scrollTop = panel.scrollHeight
        return panel.scrollTop
      })()`)

      await pointAt(wide, 0)

      const preview = await wide.evaluate<boolean>(`(() => {
        const panel = document.querySelector('.preview-panel').getBoundingClientRect()
        const shown = document
          .querySelector('.preview-panel .option-preview:not([inert])')
          .getBoundingClientRect()
        return shown.top >= panel.top && shown.bottom <= panel.bottom
      })()`)

      return { options, scrolled: scrolled > 500, preview }
    })

    expect(seen).toEqual({ options: true, scrolled: true, preview: true })
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
