import type { Html } from 'effect/ui/html'

export type ResizerProps = {
  readonly label: string
  readonly placement: string
  readonly width: number
  readonly min: number
  readonly max: number
  readonly resizing: boolean
  readonly grows: 'ArrowLeft' | 'ArrowRight'
}

export type ResizerActions<M> = {
  readonly started: (x: number, pointer: number) => M
  readonly moved: (x: number, pointer: number) => M
  readonly cancelled: M
  readonly nudged: (steps: number) => M
}

export const resizer = <M>(h: Html.H<M>, props: ResizerProps, actions: ResizerActions<M>) =>
  h.div
    .class('resizer', props.placement)
    .attrs({
      role: 'separator',
      tabindex: '0',
      'aria-label': props.label,
      'aria-orientation': 'vertical',
      'aria-valuenow': String(props.width),
      'aria-valuemin': String(props.min),
      'aria-valuemax': String(props.max),
      'data-resizing': props.resizing ? '' : undefined,
    })
    .on(
      'pointerdown',
      ({ button, x, pointerId }) => (button === 0 ? actions.started(x, pointerId) : undefined),
      {
        capturePointer: true,
        preventDefault: true,
      },
    )
    .on(
      'keydown',
      ({ key }) => {
        switch (key) {
          case 'ArrowLeft':
          case 'ArrowRight':
            return actions.nudged(key === props.grows ? 1 : -1)
          case 'Escape':
            return props.resizing ? actions.cancelled : undefined
          default:
            return undefined
        }
      },
      { preventDefault: true },
    )
    .on('pointermove', ({ x, pointerId }) =>
      props.resizing ? actions.moved(x, pointerId) : undefined,
    )
    .children(h.span.class('resizer-grip').attr('aria-hidden', 'true'))
