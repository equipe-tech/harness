import type { Page } from 'bloodwright-core/runner'

type ProtocolValue =
  | string
  | number
  | boolean
  | ReadonlyArray<ProtocolValue>
  | { readonly [name: string]: ProtocolValue }

declare module 'bloodwright-core/runner' {
  interface Page {
    readonly keyboard: { press(key: string): Promise<void> }
    send(method: string, params?: { readonly [name: string]: ProtocolValue }): Promise<void>
    reload(): Promise<void>
  }
}

type Fixture = {
  readonly stylesheets?: ReadonlyArray<string>
  readonly extraCss?: string
}

type Mount = {
  readonly head?: string
  readonly body?: string
}

export const serverUrl = (path: string) => {
  const origin = process.env.BLOODWRIGHT_ORIGIN

  if (origin === undefined) {
    throw new Error('Run these tests with bun dev/scripts/bloodwright-tests.ts')
  }

  return new URL(path, origin).href
}

const sourcePath = (entrypoint: string) =>
  entrypoint.slice(new URL('./', import.meta.url).href.length)

export const bundleUrl = (entrypoint: string) => serverUrl(`/bundle/${sourcePath(entrypoint)}`)

export const fetchText = async (url: string) => (await fetch(url)).text()

export const fixturePage = (entrypoint: string, options: Fixture = {}) => {
  const open = async (page: Page, mount: Mount = {}) => {
    const url = new URL(serverUrl('/fixture'))

    url.searchParams.set('entry', sourcePath(entrypoint))

    url.searchParams.set('stylesheets', (options.stylesheets ?? []).join(','))

    for (const [name, value] of Object.entries({ extraCss: options.extraCss, ...mount })) {
      if (value !== undefined) {
        url.searchParams.set(name, value)
      }
    }

    await page.goto(url.href)
  }

  return open
}

export const until = async (page: Page, condition: string, timeoutMs = 3000) => {
  const met = await page.evaluate(`new Promise((resolve) => {
    const deadline = performance.now() + ${timeoutMs}
    const check = () => {
      if (${condition}) resolve(true)
      else if (performance.now() >= deadline) resolve(false)
      else requestAnimationFrame(check)
    }
    check()
  })`)

  if (met !== true) {
    throw new Error(`Condition not met within ${timeoutMs} ms: ${condition}`)
  }
}

export const emulateMedia = (page: Page, features: Readonly<Record<string, string>>) =>
  page.send('Emulation.setEmulatedMedia', {
    features: Object.entries(features).map(([name, value]) => ({ name, value })),
  })
