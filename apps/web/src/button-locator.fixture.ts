import { HtmlLocator } from 'effect/ui/html/testing'

export const button = (name: string | RegExp) => HtmlLocator.role('button', { name })

export const menuItem = (name: string) => HtmlLocator.role('menuitem', { name })
