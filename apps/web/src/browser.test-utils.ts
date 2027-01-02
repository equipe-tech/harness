import { afterAll, beforeAll } from 'bun:test'

import { browserLaunch } from '../../../dev/scripts/browser-profile.test-utils.ts'

export const browserPage = (width?: number, height?: number) => {
  const { dataStore, path } = browserLaunch()

  return new Bun.WebView({
    backend: {
      type: 'chrome',
      url: false,
      ...(path !== undefined && { path }),
      argv: ['--disable-background-networking', '--disable-component-update'],
    },
    dataStore,
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
  })
}

const stylesheetText = async (names: ReadonlyArray<string>) => {
  const sheets = names.map((name) => Bun.file(new URL(`./${name}.css`, import.meta.url)).text())

  return (await Promise.all(sheets)).join('\n')
}

export const browserFixture = async (
  entrypoint: string,
  stylesheets: ReadonlyArray<string> = [],
): Promise<string> => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(entrypoint)],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error(`Missing browser fixture bundle for ${entrypoint}`)
  }

  const code = await bundle.text()

  if (stylesheets.length === 0) {
    return code
  }

  return `(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(${JSON.stringify(await stylesheetText(stylesheets))})
    document.adoptedStyleSheets = [sheet];
    ${code}
  })()`
}

export const button = (label: string) =>
  `[...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent).startsWith('${label}'))`

export const waitFor = (page: Bun.WebView, condition: string, timeoutMs = 3000) =>
  page.evaluate<boolean>(`new Promise((resolve) => {
    const deadline = performance.now() + ${timeoutMs}
    const check = () => {
      if (${condition}) resolve(true)
      else if (performance.now() >= deadline) resolve(false)
      else requestAnimationFrame(check)
    }
    check()
  })`)

export const emulateHover = (page: Bun.WebView, hover: boolean) =>
  page.evaluate(`(() => {
    for (const rule of Array.from(document.styleSheets).flatMap((sheet) => Array.from(sheet.cssRules))) {
      if (rule.media?.mediaText === '(hover: hover) and (pointer: fine)') rule.media.mediaText = '${hover ? 'all' : 'not all'}'
      else if (rule.media?.mediaText === '(hover: none)') rule.media.mediaText = '${hover ? 'not all' : 'all'}'
    }
  })()`)

export const sharedBrowserPage = () => {
  const pages = new Map<string, Bun.WebView>()

  afterAll(() => {
    for (const page of pages.values()) {
      page.close()
    }
  })

  return async (width?: number, height?: number): Promise<Bun.WebView> => {
    const key = `${width ?? ''}x${height ?? ''}`

    const existing = pages.get(key)

    const page = existing ?? browserPage(width, height)

    if (!existing) {
      await page.navigate('about:blank')

      pages.set(key, page)
    }

    await page.cdp('Emulation.clearDeviceMetricsOverride')

    await page.cdp('Emulation.setEmulatedMedia', { features: [] })

    return page
  }
}

type FixtureMount = {
  readonly width?: number
  readonly height?: number
  readonly body?: string
  readonly head?: string
  readonly reducedMotion?: 'reduce' | 'no-preference'
}

export const serveBrowserFixture = (
  entrypoint: string,
  options: {
    readonly stylesheets?: ReadonlyArray<string>
    readonly extraCss?: string
  } = {},
) => {
  const openPage = sharedBrowserPage()
  let server: Bun.Server<undefined> | undefined

  beforeAll(async () => {
    const [js, sheets] = await Promise.all([
      browserFixture(entrypoint),
      stylesheetText(options.stylesheets ?? []),
    ])

    const css = [sheets, options.extraCss ?? ''].filter(Boolean).join('\n')

    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        const url = new URL(request.url)

        if (url.pathname === '/fixture.js') {
          return new Response(js, {
            headers: {
              'content-type': 'text/javascript; charset=utf-8',
              'cache-control': 'public, max-age=31536000, immutable',
            },
          })
        }

        if (url.pathname === '/fixture.css') {
          return new Response(css, {
            headers: {
              'content-type': 'text/css; charset=utf-8',
              'cache-control': 'public, max-age=31536000, immutable',
            },
          })
        }

        const body = url.searchParams.get('body') ?? '<body>'
        const head = url.searchParams.get('head') ?? ''
        const styleLink = css ? '<link rel="stylesheet" href="/fixture.css">' : ''

        return new Response(
          `<!doctype html><head><meta charset="utf-8">${head}${styleLink}</head>${body}<script defer src="/fixture.js"></script></body>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      },
    })
  })

  afterAll(async () => {
    await server?.stop(true)
  })

  return async (mount: FixtureMount = {}): Promise<Bun.WebView> => {
    const active = server

    if (!active) {
      throw new Error('Browser fixture not initialized')
    }

    const page = await openPage(mount.width, mount.height)

    if (mount.reducedMotion) {
      await page.cdp('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: mount.reducedMotion }],
      })
    }

    const url = new URL('/', active.url)

    if (mount.body) {
      url.searchParams.set('body', mount.body)
    }

    if (mount.head) {
      url.searchParams.set('head', mount.head)
    }

    await page.navigate(url.href)

    return page
  }
}
