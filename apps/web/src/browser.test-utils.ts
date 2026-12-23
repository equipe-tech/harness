import { afterAll, beforeAll } from 'bun:test'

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

  const css = await Promise.all(
    stylesheets.map((name) => Bun.file(new URL(`./${name}.css`, import.meta.url)).text()),
  )

  return `(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(${JSON.stringify(css.join('\n'))})
    document.adoptedStyleSheets = [sheet];
    ${code}
  })()`
}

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

const openSizedPage = async (
  pages: Map<string, Bun.WebView>,
  width: number | undefined,
  height: number | undefined,
) => {
  const key = `${width ?? ''}x${height ?? ''}`
  const existing = pages.get(key)

  if (existing) {
    return existing
  }

  const created = new Bun.WebView({
    backend: 'chrome',
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
  })

  await created.navigate('about:blank')

  pages.set(key, created)

  return created
}

export const sharedBrowserPage = () => {
  const pages = new Map<string, Bun.WebView>()

  afterAll(() => {
    for (const page of pages.values()) {
      page.close()
    }

    pages.clear()
  })

  return async (width?: number, height?: number): Promise<Bun.WebView> => {
    const page = await openSizedPage(pages, width, height)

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
  const pages = new Map<string, Bun.WebView>()
  let server: Bun.Server<undefined> | undefined

  beforeAll(async () => {
    const [js, ...cssParts] = await Promise.all([
      browserFixture(entrypoint),
      ...(options.stylesheets ?? []).map((name) =>
        Bun.file(new URL(`./${name}.css`, import.meta.url)).text(),
      ),
    ])

    const css = [...cssParts, options.extraCss ?? ''].filter(Boolean).join('\n')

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
    for (const page of pages.values()) {
      page.close()
    }

    pages.clear()

    await server?.stop(true)

    server = undefined
  })

  return async (mount: FixtureMount = {}): Promise<Bun.WebView> => {
    const active = server

    if (!active) {
      throw new Error('Browser fixture not initialized')
    }

    const page = await openSizedPage(pages, mount.width, mount.height)

    await page.cdp('Emulation.setEmulatedMedia', {
      features: mount.reducedMotion
        ? [{ name: 'prefers-reduced-motion', value: mount.reducedMotion }]
        : [],
    })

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
