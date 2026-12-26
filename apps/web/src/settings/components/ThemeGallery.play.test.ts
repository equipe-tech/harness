import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'
import { HtmlLocator, HtmlPlay, TestMediaQueries } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { defaultPreferences } from '../preferences.ts'
import { builtInThemes } from '../theme-colors.ts'
import { ThemeGallery } from './ThemeGallery.ts'

const props = { image: null, operation: 'Idle' as const, failure: null }
const opacity = HtmlLocator.role('slider', { name: 'Window opacity' })
const scheme = '(prefers-color-scheme: dark)'
const host = Layer.merge(TestHost.layer(), TestMediaQueries.layer)

test('System enables glass only at night and offers the saved night theme during the day', async () => {
  const colors = { ...defaultPreferences.colors, light: 'GitHub Light', dark: 'Dracula' }
  const preferences = { ...defaultPreferences, theme: 'System', colors, windowOpacity: 74 } as const

  const events = await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThemeGallery, { ...props, preferences })

    yield* TestMediaQueries.set(scheme, true)

    yield* play.expect(opacity).toBeDisabled(false)

    yield* TestMediaQueries.set(scheme, false)

    yield* play.expect(opacity).toBeDisabled()

    yield* play.click(HtmlLocator.role('button', { name: 'Switch to dark' }))

    return play.root.emitted
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)

  expect(events).toEqual([
    {
      _tag: 'RequestedPreferences',
      preferences: {
        ...preferences,
        theme: 'Dark',
        colors: { ...colors, system: { light: 'GitHub Light', dark: 'Dracula' } },
      },
    },
  ])
})

const importFoam = async (appearance: 'light' | 'dark', base = defaultPreferences) => {
  const existing = {
    ...builtInThemes[0],
    name: 'Foam',
    appearance,
    dark: { ...builtInThemes[0].dark, canvas: '#112233' },
  }

  const colors = { ...base.colors, custom: [existing] }
  const preferences = { ...base, colors }

  const events = await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThemeGallery, { ...props, preferences })

    yield* play.click(HtmlLocator.role('button', { name: 'Import' }))

    yield* play.type(
      HtmlLocator.role('textbox', { name: 'Theme JSON' }),
      '{"name":"Foam","appearance":"light","colors":{"window":"#ffeedd"}}',
    )

    yield* play.click(HtmlLocator.role('button', { name: 'Review colors' }))

    expect(play.root.emitted).toEqual([])

    yield* play.click(HtmlLocator.role('button', { name: 'Save theme' }))

    return play.root.emitted
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)

  return events
}

test('reviewing a replacement does not apply it until saved and switches to its appearance', async () => {
  const events = await importFoam('light')

  expect(events).toMatchObject([
    {
      _tag: 'RequestedPreferences',
      preferences: {
        theme: 'Light',
        colors: { light: 'Foam', custom: [{ name: 'Foam', light: { canvas: '#ffeedd' } }] },
      },
    },
  ])
})

test('identifies the invalid theme key without leaving the import dialog', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThemeGallery, { ...props, preferences: defaultPreferences })

    yield* play.click(HtmlLocator.role('button', { name: 'Import' }))

    yield* play.type(
      HtmlLocator.role('textbox', { name: 'Theme JSON' }),
      '{"name":"Storm","appearance":"dark","colors":{"window":"navy"}}',
    )

    yield* play.click(HtmlLocator.role('button', { name: 'Review colors' }))

    yield* play.expect(Locator.text('Use #RRGGBB or #RRGGBBAA for colors.window.')).toExist()

    expect(play.root.emitted).toEqual([])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('a same-name light import preserves the dark theme and selects a new copy', async () => {
  expect(await importFoam('dark')).toMatchObject([
    {
      _tag: 'RequestedPreferences',
      preferences: {
        theme: 'Light',
        colors: {
          light: 'Foam copy',
          custom: [
            { name: 'Foam', appearance: 'dark', dark: { canvas: '#112233' } },
            { name: 'Foam copy', appearance: 'light', light: { canvas: '#ffeedd' } },
          ],
        },
      },
    },
  ])
})

test('a wallpaper can be replaced during a save but not during removal', async () => {
  await Effect.gen(function* () {
    const current = { ...props, preferences: defaultPreferences, image: new Blob(['image']) }
    const play = yield* HtmlPlay.make(ThemeGallery, { ...current, operation: 'Saving' })
    const picker = Locator.attr('aria-label', 'Change background')

    yield* play.expect(picker).toBeDisabled(false)

    yield* play.expect(HtmlLocator.role('button', { name: 'Remove background' })).toBeDisabled()

    play.root.setProps({ ...current, operation: 'Removing' })

    yield* play.expect(picker).toBeDisabled()
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('theme options expose distinct built-in and custom groups to assistive technology', async () => {
  await Effect.gen(function* () {
    const custom = [{ ...builtInThemes[0], name: 'Harness Light', appearance: 'light' as const }]
    const preferences = { ...defaultPreferences, colors: { ...defaultPreferences.colors, custom } }
    const play = yield* HtmlPlay.make(ThemeGallery, { ...props, preferences })

    yield* play.click(HtmlLocator.role('combobox', { name: 'Theme' }))

    yield* play.expect(HtmlLocator.role('group', { name: 'Light' })).toExist()

    yield* play.expect(HtmlLocator.role('group', { name: 'Custom' })).toExist()
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('a light-only import in System updates Day and preserves Night', async () => {
  const events = await importFoam('light', {
    ...defaultPreferences,
    theme: 'System',
    colors: { ...defaultPreferences.colors, light: 'GitHub Light', dark: 'Dracula' },
  })

  expect(events).toMatchObject([
    {
      _tag: 'RequestedPreferences',
      preferences: {
        theme: 'System',
        colors: { light: 'Foam', dark: 'Dracula' },
      },
    },
  ])
})
