import { Effect } from 'effect'
import { Mount } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

const FaviconFallback = Mount.make('FaviconFallback', {}, (image: HTMLImageElement) =>
  Effect.callback<never>(() => {
    const failed = () => {
      image.dataset['failed'] = ''
    }

    if (image.complete && image.naturalWidth === 0) {
      failed()
    }

    image.addEventListener('error', failed)

    return Effect.sync(() => image.removeEventListener('error', failed))
  }),
)

const privateSuffixes = ['.local', '.localhost', '.internal', '.lan', '.home.arpa', '.test']

const isPublicHost = (host: string) =>
  host.includes('.') &&
  !host.startsWith('[') &&
  !/^[\d.]+$/u.test(host) &&
  !privateSuffixes.some((suffix) => host.endsWith(suffix))

const isWebUrl = (url: URL | null): url is URL =>
  url !== null && (url.protocol === 'https:' || url.protocol === 'http:')

const faviconSource = (url: URL) => {
  const host = url.hostname.toLowerCase()

  return url.port === '' && isPublicHost(host) ? `https://${host}/favicon.ico` : undefined
}

const favicon = <M>(h: Html.H<M>, url: URL) => {
  const source = faviconSource(url)

  return h.span
    .class('link-icon')
    .attr('aria-hidden', 'true')
    .children(
      source !== undefined &&
        h.img
          .attrs({ src: source, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' })
          .onMount(FaviconFallback()),
      icon(h, 'globe'),
    )
}

export const outbound = { target: '_blank', rel: 'noreferrer' }

export const externalLink = <M, R = never>(
  h: Html.H<M>,
  href: string,
  content: View.Input<M, R>,
  title?: string,
) => {
  const url = URL.parse(href)
  const link = h.a.attrs({ ...outbound, href, title })

  return isWebUrl(url)
    ? link.class('message-link').children(favicon(h, url), content)
    : link.children(content)
}
