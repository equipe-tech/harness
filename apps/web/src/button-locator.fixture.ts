import { HtmlLocator } from 'effect/ui/html/testing'

export const button = (name: string) => HtmlLocator.role('button', { name })
