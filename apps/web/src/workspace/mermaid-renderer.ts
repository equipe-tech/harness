import { Effect, Queue, Schema, Stream } from 'effect'

export const MermaidImage = Schema.Struct({
  file: Schema.instanceOf(Blob),
  alt: Schema.String,
  ratio: Schema.Number,
})

const sourceLimit = 50_000

const shapes = [
  'svg',
  'title',
  'desc',
  'defs',
  'lineargradient',
  'stop',
  'g',
  'path',
  'rect',
  'ellipse',
  'circle',
  'line',
  'polygon',
  'polyline',
  'text',
  'tspan',
]

const attributes = [
  'xmlns',
  'viewbox',
  'width',
  'height',
  'preserveaspectratio',
  'id',
  'transform',
  'd',
  'points',
  'x',
  'y',
  'x1',
  'x2',
  'y1',
  'y2',
  'dx',
  'dy',
  'cx',
  'cy',
  'rx',
  'ry',
  'r',
  'gradientunits',
  'offset',
  'stop-color',
  'fill',
  'fill-opacity',
  'fill-rule',
  'opacity',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linejoin',
  'stroke-linecap',
  'stroke-dasharray',
  'stroke-dashoffset',
  'font-size',
  'font-weight',
  'font-style',
  'font-family',
  'xml:space',
  'text-anchor',
  'text-decoration',
  'baseline-shift',
  'data-pele-style',
  'color',
]

const localGradient = /^url\(#[\w-]+\)(?: var\(--pele-series-\d+,#[\da-f]+\))?$/iu

const safePaint = (value: string) => /^[\w\s(),%.#-]+$/u.test(value) && !/url\s*\(/iu.test(value)

const paintProperties = new Set([
  ...attributes,
  'font',
  'letter-spacing',
  'word-spacing',
  'direction',
  'text-transform',
])

const applyPaint = (node: SVGElement, style: string) => {
  for (const declaration of style.split(';')) {
    const [name, value] = declaration.split(':')

    if (
      name &&
      value &&
      safePaint(value) &&
      (paintProperties.has(name) || /^--(?:_[a-z]+|pele-series-[1-8])$/u.test(name))
    ) {
      node.style.setProperty(name, value)
    }
  }
}

const restrictPaint = (fragment: DocumentFragment) => {
  for (const node of fragment.querySelectorAll<SVGElement>('[data-pele-style]')) {
    const paint = node.getAttribute('data-pele-style')

    node.removeAttribute('data-pele-style')

    if (paint) {
      applyPaint(node, paint)
    }
  }

  for (const node of fragment.querySelectorAll('[fill], [stroke], [stop-color]')) {
    for (const name of ['fill', 'stroke', 'stop-color']) {
      const value = node.getAttribute(name)

      if (value && !safePaint(value) && !localGradient.test(value)) {
        node.removeAttribute(name)
      }
    }
  }
}

const draw = async (code: string, signal: AbortSignal) => {
  const [{ renderAsync }, { default: purify }] = await Promise.all([
    import('pele/lazy'),
    import('dompurify'),
  ])

  signal.throwIfAborted()

  const result = await renderAsync(code, {
    links: false,
    images: false,
    responsive: false,
    limit: sourceLimit,
    maxEdges: 500,
    outputLimit: 2_000_000,
  })

  signal.throwIfAborted()

  const inertSvg = result.svg.replaceAll(' style="', ' data-pele-style="')

  const fragment = purify.sanitize(inertSvg, {
    ALLOWED_TAGS: shapes,
    ALLOWED_ATTR: attributes,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  })

  const svg = fragment?.querySelector('svg')

  const ratio = result.width / result.height

  if (!fragment || !svg || !svg.childElementCount || !Number.isFinite(ratio) || ratio <= 0) {
    return null
  }

  restrictPaint(fragment)

  const title = svg.querySelector(':scope > title')?.textContent
  const description = svg.querySelector(':scope > desc')?.textContent
  const alt = [title || `Mermaid ${result.type} diagram`, description].filter(Boolean).join(': ')
  const background = document.createElementNS(svg.namespaceURI, 'rect')

  background.setAttribute('width', '100%')

  background.setAttribute('height', '100%')

  svg.prepend(background)

  return { svg, background, alt, ratio }
}

const palette = (host: HTMLElement) => {
  const style = getComputedStyle(host)

  return { bg: style.backgroundColor, fg: style.color, muted: style.borderTopColor }
}

type Palette = ReturnType<typeof palette>

const palettes = (host: HTMLElement) =>
  Stream.callback<Palette>((queue) =>
    Effect.gen(function* () {
      const read = () => Queue.offerUnsafe(queue, palette(host))
      const root = host.ownerDocument.documentElement
      const observer = new MutationObserver(read)
      const scheme = matchMedia('(prefers-color-scheme: dark)')

      observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'style'] })

      scheme.addEventListener('change', read)

      read()

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.disconnect()

          scheme.removeEventListener('change', read)
        }),
      )
    }),
  ).pipe(Stream.changesWith((a, b) => a.bg === b.bg && a.fg === b.fg && a.muted === b.muted))

const themedImage = (
  { svg, background, alt, ratio }: NonNullable<Awaited<ReturnType<typeof draw>>>,
  { bg, fg, muted }: Palette,
) => {
  background.setAttribute('fill', bg)

  svg.style.setProperty('--pele-bg', bg)

  svg.style.setProperty('--pele-fg', fg)

  svg.style.setProperty('--pele-muted', muted)

  svg.style.setProperty('--pele-line', fg)

  svg.style.setProperty('--pele-border', muted)

  svg.style.setProperty('--pele-surface', `color-mix(in srgb, ${fg} 7%, ${bg})`)

  svg.style.setProperty('--pele-surface-alt', `color-mix(in srgb, ${fg} 14%, ${bg})`)

  const source = new XMLSerializer().serializeToString(svg)

  return { alt, ratio, file: new Blob([source], { type: 'image/svg+xml' }) }
}

const nearViewport = (host: HTMLElement) =>
  Effect.callback<void>((resume) => {
    if (typeof IntersectionObserver === 'undefined') {
      return resume(Effect.void)
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect()

          resume(Effect.void)
        }
      },
      { rootMargin: '400px' },
    )

    observer.observe(host)

    return Effect.sync(() => observer.disconnect())
  })

export const renderMermaid = (host: HTMLElement, code: string) => {
  if (code.length > sourceLimit || !code.trim()) {
    return Stream.make(null)
  }

  return nearViewport(host).pipe(
    Effect.andThen(
      Effect.tryPromise((signal) => draw(code, signal)).pipe(Effect.timeout('15 seconds')),
    ),
    Effect.map((drawing) =>
      drawing === null
        ? Stream.make(null)
        : palettes(host).pipe(
            Stream.mapEffect((colors) => Effect.try(() => themedImage(drawing, colors))),
          ),
    ),
    Stream.unwrap,
    Stream.orElseSucceed(() => null),
  )
}
