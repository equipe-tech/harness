# Effect UI

Effect UI is the frontend framework in the `effect` package. A component is Schemas plus `init`, `update`, and `view`.
The [Effect UI guides](https://github.com/Effect-TS/effect/tree/effect%404.2.0/ai-docs/src/90_ui) are the source for these conventions.
After `bun run repos:sync`, read them under `repos/effect/ai-docs/src/90_ui/`, starting with `01_basics/LLMS.md`.

## Entry points

| Module | Contents |
| --- | --- |
| `effect/ui` | Components, Commands, queries, routing, validation, and shared state |
| `effect/ui/html` | HTML elements, the browser host and router, and server rendering |
| `effect/ui/kit` | Unstyled, accessible components such as `Dialog` and `Select` |
| `effect/ui/testing`, `effect/ui/html/testing` | `Story`, `Scene`, and `Play` |

`effect/ui` and `effect/ui/testing` are host-neutral. Only the `effect/ui/html` modules need the DOM library types.
Effect UI requires `strict` and `exactOptionalPropertyTypes`, which [tsconfig.base.json](../../../tsconfig.base.json) enables.

## Components

- Keep `update` pure, with one handler per message tag. Run I/O through a `Command`, a query, or a mount.
- Name messages as past-tense facts, verb first: `UpdatedTitle`, `ClickedDelete`, `SucceededRenameNote`. Never use `Set*`, `Update*`, or a bare imperative.
- Name events for what the parent learns: `Renamed`, or `Requested*` for a change to a prop.
- Name a Command for what its body does, such as `RenameNote`. Its key keeps the feature prefix, such as `notes/RenameNote`.
- Name a component's Schemas `<Component>Props`, `<Component>Model`, `<Component>Message`, and `<Component>Events`.
- Never add a no-op message. A component without messages takes `message: Schema.Never`.

## Project structure

An Effect UI app lays out its `src/` directory like the guide fixtures:

| Path | Contents |
| --- | --- |
| `App.ts` | The root component, which imports the pages |
| `routes.ts` | The route table, apart from `App.ts` so pages can link |
| `domain/` | Schemas, errors, pure functions, and query tags |
| `queries/` | One query per file |
| `kit/` | Headless or slotted parts that no feature owns |
| `components/` | App components shared by several features |
| `<feature>/services/`, `<feature>/components/` | One folder per feature, with its services and components |
| `pages/` | One file per route. Folders mirror the URL |

- `domain` imports only packages and other `domain` files. `queries` import `domain` and services.
- Features import `domain`, `queries`, and `kit`. Pages import features, shared components, and queries.
- Nothing imports a page except `App.ts`.
- Declare `#components/*`, `#domain/*`, and `#queries/*` once in the app's `package.json` `imports`. Every other import is relative, with its `.ts` extension.
- Keep a Command in the file of the component that runs it. Never create a shared `commands/` folder.

## Design system

The Wonder file `Harness · Shell` is the source for the visual system. Its `System Design` page defines the tokens and the components.

| Path in `apps/web/src` | Contents |
| --- | --- |
| `tokens.css` | The System tokens: gray ramps, surfaces, ink, edges, states, status, controls, elevation, type, space, and radius |
| `styles.css` | The component and shell rules, written with those tokens |
| `components/Button.ts`, `Badge.ts`, `Input.ts` | The class lists of the System components and their variants |
| `components/ThreadStatus.ts` | The dither glyph for the five thread statuses |

- A token keeps the Wonder name without the theme prefix. `dark/surface/sheet` and `light/surface/sheet` become `--surface-sheet`.
- A color token defaults to its dark value. An `@supports` block at the end of `tokens.css` redefines it with `light-dark()` for both themes.
- Change the dark value of a color token in both places. The `color-scheme` of the page selects the theme.
- The app sets `color-scheme: dark` in `styles.css` and in both HTML entries, so only the dark theme renders.
- Use a token for every color, size, space, and radius that the System defines. Never add a token that the Wonder file does not have.
- Status colors mark the state of an agent or a pull request only. Every other element is gray.
- The server blocks inline styles. Express a state with a class or an attribute.
- Check each new or changed view at a width of 360 pixels. Long text must wrap or truncate, and every control must stay reachable.

## Layers

- A component provides its own domain Layers with `Component.provide`. The plain name is the provided component.
- The bare component takes the `NoDeps` suffix, such as `NotePageNoDeps`, for tests. Export it when a test imports it.
- A Mount or Command that acquires a resource releases it in its finalizer, including on interruption. Examples are an object URL, an audio context, and a child process.
- An entry module defines no components and provides only platform Layers, such as the router, the HTTP client, and logging.
- The root component provides stateful services whose lifetime it owns, such as a session.

## Testing

| Need | Tool | Guide |
| --- | --- | --- |
| Drive `update` with messages and resolve Commands by hand | `Story` | `10_testing/10_story.ts` |
| Check an invariant across message and result orders | `Story.explore` | `10_testing/20_story-explore.ts` |
| Type, click, and query by role through the real view | `HtmlScene` | `10_testing/30_scene.ts` |
| Run a Command body over an in-memory service | The Command Layer | `10_testing/50_command.ts` |
| Mount on `TestHost` with real Commands and `TestClock` | `HtmlPlay` | `10_testing/60_play.ts` |
| Test the whole app with a memory router and a test HTTP client | `Router.memory` | `10_testing/90_app.ts` |

The guides use `@effect/vitest`. This repository runs every suite on `bun test`, so run the Effect with `Effect.runPromise` inside `bun:test` cases.
A whole-app test swaps platform Layers, never domain services.
