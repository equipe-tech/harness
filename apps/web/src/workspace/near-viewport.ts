import { Stream } from 'effect'
import { HtmlMount } from 'effect/ui/html'

export const nearViewport = (host: HTMLElement) =>
  HtmlMount.onScreen(host, { rootMargin: '400px' }).pipe(Stream.filter(Boolean), Stream.runHead)
