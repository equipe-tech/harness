import type { Page } from 'bloodwright-core/runner'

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
  try {
    await page.waitForFunction(`Boolean(${condition})`, undefined, { timeout: timeoutMs })
  } catch (error) {
    throw new Error(`Could not satisfy condition: ${condition}`, { cause: error })
  }
}
