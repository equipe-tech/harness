import { Effect, Option, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import { Html } from 'effect/ui/html'

const MathFormulaProps = Schema.Struct({
  tex: Schema.String,
  display: Schema.Boolean,
  source: Schema.String,
})

const rejectedCommandColor = 'katex-error'

const loadTypesetter = async () => {
  const [{ default: katex }, { default: purify }] = await Promise.all([
    import('katex'),
    import('dompurify'),
  ])

  return Option.liftThrowable(({ tex, display }: typeof MathFormulaProps.Type) => {
    if (tex.length > 4096 || !tex.trim()) {
      return null
    }

    const markup = katex.renderToString(tex, {
      output: 'mathml',
      displayMode: display,
      trust: false,
      throwOnError: true,
      strict: 'error',
      maxExpand: 500,
      maxSize: 10,
      errorColor: rejectedCommandColor,
    })

    if (markup.length > 200_000) {
      return null
    }

    const fragment = purify.sanitize(markup, {
      USE_PROFILES: { mathMl: true },
      ADD_TAGS: ['semantics', 'annotation'],
      FORBID_ATTR: ['style', 'href', 'xlink:href', 'src', 'id'],
      ALLOW_DATA_ATTR: false,
      RETURN_DOM_FRAGMENT: true,
    })

    const math = fragment?.querySelector('math')

    return math?.namespaceURI === 'http://www.w3.org/1998/Math/MathML' &&
      !math.querySelector(`[mathcolor="${rejectedCommandColor}"]`)
      ? math
      : null
  })
}

const TypesetFormula = Mount.make(
  'TypesetFormula',
  { args: MathFormulaProps },
  (node: HTMLSpanElement, _initial, changes) =>
    Effect.gen(function* () {
      const typeset = yield* Effect.tryPromise(loadTypesetter)
      const root = node.shadowRoot ?? node.attachShadow({ mode: 'open' })

      yield* Stream.runForEach(changes, (props) =>
        Effect.sync(() => {
          const math = Option.getOrNull(typeset(props))

          root.replaceChildren(math ?? '')

          node.nextElementSibling?.setAttribute('aria-hidden', String(math !== null))
        }),
      )
    }).pipe(Effect.ignore, Effect.as(Component.noop)),
)

export const MathFormula = Html.component({
  name: 'MathFormula',
  props: MathFormulaProps,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    h.span
      .class(h.props.display ? 'math-formula math-display' : 'math-formula')
      .attr('data-thread-find-atom', h.props.tex)
      .children(
        h.span.class('math-typeset').onMount(TypesetFormula(h.props)),
        h.span.class('math-source').children(h.props.source),
      ),
})
