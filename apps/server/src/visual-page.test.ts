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

      const drawn = await waitFor(
        page,
        `(() => {
          const frames = [...document.querySelectorAll('.visual-page-box > iframe')]
          return frames.length > 0 && frames.every(({ style }) => parseInt(style.height) >= 460)
        })()`,
        20_000,
      )

      const places = () =>
        page.evaluate<ReadonlyArray<{ x: number; y: number }>>(`new Promise((resolve) => {
          let last = ''
          let still = 0
          const read = () => {
            const options = [...document.querySelectorAll('.question-list > button')].map((option) => {
              const { x, y, width, height } = option.getBoundingClientRect()
              return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) }
            })
            const place = JSON.stringify(options)
            still = place === last ? still + 1 : 0
            last = place
            if (still > 30) resolve(options)
            else requestAnimationFrame(read)
          }
          read()
        })`)

      const before = await places()

      await page.evaluate(`(() => {
        window.reloads = 0
        addEventListener('message', ({ data }) => {
          if (data._tag === 'Opened') window.reloads += 1
        })
      })()`)

      const moves = []

      for (const { x, y } of [before[2], before[1], before[2]].filter(
        (place) => place !== undefined,
      )) {
        await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

        moves.push(await places())
      }

      return {
        drawn,
        before,
        moves,
        shown: await page.evaluate<string>(
          "document.querySelector('.question-option[data-shown] .question-option-label').textContent",
        ),
        reloads: await page.evaluate<number>('window.reloads'),
      }
    })

    expect(seen.drawn).toBe(true)
    expect(seen.before).toHaveLength(3)
    expect(seen.moves).toEqual([seen.before, seen.before, seen.before])
    expect(seen.shown).toBe('Single list')
    expect(seen.reloads).toBe(0)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
