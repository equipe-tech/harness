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

## Interaction performance

### Edits and selections

- Deliver the latest edit and caret before Enter, Tab, or a click can consume them. Respect composition and multiline shortcuts. Debounce remote lookup and persistence, not the source of truth. Show local choices without waiting for the network.
- Key results by their actual owner, including thread, project, path, and account where applicable. Use `dropPrevious: true` on a `query` when an old result could change the target of an action. For `queryMany` entries such as account-specific lists and destination checks, use `restore: false` to keep results out of navigation history. Reject pending or mismatched results in the handler and recheck the current choice on keyboard activation. A disabled button is not a guard for other input paths.
- Keep unrelated reads parallel. Preload bounded work only on credible intent. Invalidate or reconcile affected keys after a write. Scope caches by identity, bound their retention, and release browser resources on eviction or unmount.

### Writes and live state

- Show a pending state in the same update that starts a write. Separate reversible UI projection from durable success. Preserve destructive confirmations and server-side authorization. Never infer a server ID or an approved checkout from a local selection.
- Match a receipt and live event by operation and owner, not text, time, or array position. Handle either order. Retry unchanged input with the same identity. Preserve newer edits and navigation on failure. Serialize conflicting writes per owner and field, not across unrelated threads.
- Keep optional enrichment outside submission and locks. Recheck ownership at the write boundary. Interactive changes must wake the affected view without waiting for background pacing. Prefer metadata or deltas over resending an unchanged history. Keep a full resync for reconnects and incompatible clients.

### Viewports and proof

- Bound mounted rows to the viewport, overscan, and explicitly retained interactions. Use stable identities. Preserve focus, tab order, menus, expansion, and scroll anchors when rows are measured or replaced. Check reduced motion and manual interruption, not just smooth scrolling.
- Prove event order with controlled completions and the test clock. Exercise a final edit immediately followed by submission, a superseded query or write, and either order of acknowledgment and echo where applicable. Check the submitted value or durable state, not only the screen.
- Use a real browser for DOM input ordering, measurement, and focus. For scale changes, compare small and large controlled fixtures, including the end of the list. Assert bounded work or visible state, not elapsed milliseconds. For measurements, report sample size and median and tail latency separately for first useful feedback and confirmation. Label injected latency and distinguish DOM updates from paint.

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
| `components/ControlHint.ts`, `ControlTooltip.ts` | The hint of a control and the one tooltip that shows it |

- A token keeps the Wonder name without the theme prefix. `dark/surface/sheet` and `light/surface/sheet` become `--surface-sheet`.
- A color token defaults to its dark value. An `@supports` block at the end of `tokens.css` redefines it with `light-dark()` for both themes.
- Change the dark value of a color token in both places. The `color-scheme` of the page selects the theme.
- The app sets `color-scheme: dark` in `styles.css` and in both HTML entries, so only the dark theme renders.
- Use a token for every color, size, space, and radius that the System defines. Never add a token that the Wonder file does not have.
- Status colors mark the state of an agent or a pull request only. The icon of a thread group can have a color that the user chose, from the palette in `group-looks.css`. That color never fills a row, a heading or a background. Every other element is gray.
- In a rule with `:has()`, name the element that the rule styles with a class, as in `.tabs:has(> .late)` or `.tabs:has(> .late) > .tab`. A bare `> *` or `> :first-child` can make the browser restyle the whole app when any element is added.
- The server blocks inline styles. Express a state with a class or an attribute.
- Never put `title` on a control. Keep `title` for truncated content.
- The tooltip shows `data-hint`, or the `aria-label` of a `.button-icon` without one. It stays closed when that text repeats the visible label and the control has no `aria-keyshortcuts`.
- Use `namedHint` to name any other control whose visible content does not name it. Use `describedHint` for text that the name lacks, such as why the control is disabled. Use `withoutHint` on a `.button-icon` that opens its own popover on hover.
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
