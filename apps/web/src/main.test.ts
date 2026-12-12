import { afterAll, beforeAll, expect, test } from 'bun:test'

let server: Bun.Server<undefined>

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./main.ts'))],
    target: 'browser',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing browser entry bundle')
  }

  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: {
      '/': new Response('<div id="app"></div>', { headers: { 'Content-Type': 'text/html' } }),
      '/main.js': new Response(bundle, { headers: { 'Content-Type': 'text/javascript' } }),
    },
  })
})

afterAll(() => server.stop(true))

test('restores the local wallpaper after the first paint without a workspace snapshot', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

  await page.navigate(server.url.href)

  const restored = await page.evaluate(`new Promise((resolve, reject) => {
    localStorage.setItem('harness/background-image', document.createElement('canvas').toDataURL('image/jpeg'))
    const deadline = performance.now() + 3000
    let mountedFrames = 0
    const check = () => {
      const sheet = document.querySelector('main')
      if (sheet?.hasAttribute('data-backdrop')) return resolve(mountedFrames >= 2)
      if (performance.now() > deadline) return resolve(false)
      if (sheet) mountedFrames++
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
    import('/main.js').catch(reject)
  })`)

  expect(restored).toBe(true)
})
