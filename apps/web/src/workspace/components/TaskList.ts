import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { ShownTasks, shownTasks } from '../task-list.ts'
import type { TaskStep } from '../task-list.ts'
import { workDuration } from '../work-summary.ts'

const looks: Record<TaskStep['status'], { readonly label: string; readonly icon: IconName }> = {
  Pending: { label: 'Pending', icon: 'circle' },
  InProgress: { label: 'Running', icon: 'issueOpen' },
  Completed: { label: 'Completed', icon: 'check' },
}

const allDone = 'All done'

const taskRow = <M>(h: Html.H<M>, { text, status, durationMs }: TaskStep, index: number) => {
  const look = looks[status]

  return h.li
    .key(String(index))
    .class('task-row')
    .attr('data-status', status)
    .children(
      icon(h, look.icon),
      h.span
        .class('task-text')
        .attr('dir', 'auto')
        .children(h.span.class('visually-hidden').children(`${look.label}: `), text),
      durationMs !== undefined &&
        h.span
          .class('task-duration')
          .children(workDuration({ startedAt: 0, finishedAt: durationMs })),
    )
}

const taskList = <M>(h: Html.H<M>) => h.ul.class('task-rows').attr('aria-label', 'Tasks')

const allTasks = <M>(h: Html.H<M>, { steps }: ShownTasks) =>
  taskList(h).children(steps.map((step, index) => taskRow(h, step, index)))

const currentTask = <M>(h: Html.H<M>, { steps, current }: ShownTasks) =>
  taskList(h).children(
    current === null
      ? h.li.class('task-row').children(allDone)
      : taskRow(h, current, steps.indexOf(current)),
  )

const taskCount = <M>(h: Html.H<M>, { done, steps }: ShownTasks) =>
  h.span
    .class('task-count')
    .attr('data-done', done === steps.length ? '' : undefined)
    .children(`${done}/${steps.length}`)

const progressText = ({ done, steps }: ShownTasks) => `${done} of ${steps.length} completed`

const TaskSectionMessage = UiSchema.TaggedEnum({ ToggledTasks: {} })

const TaskSection = Html.component({
  name: 'TaskSection',
  props: Schema.Struct({ tasks: ShownTasks }),
  model: Schema.Struct({ expanded: Schema.Boolean }),
  message: TaskSectionMessage,
}).make({
  init: () => ({ expanded: false }),
  update: { ToggledTasks: ($) => $.evolve({ expanded: !$.model.expanded }) },
  view: (h, { expanded }) => {
    const { tasks } = h.props

    return h.section
      .class('task-section')
      .attr('aria-label', 'Tasks')
      .children(
        h.div.class('environment-heading').children(
          h.h2.children('Tasks'),
          h.button
            .class(`task-toggle ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
            .attrs({
              type: 'button',
              'aria-expanded': `${expanded}`,
              'aria-label': `${expanded ? 'Collapse' : 'Expand'} tasks, ${progressText(tasks)}`,
            })
            .on('click', TaskSectionMessage.ToggledTasks())
            .children(taskCount(h, tasks), icon(h, expanded ? 'chevronDown' : 'chevronRight')),
        ),
        expanded ? allTasks(h, tasks).attr('tabindex', '0') : currentTask(h, tasks),
      )
  },
})

const TaskPillMessage = UiSchema.TaggedEnum({ ChangedOpen: { open: Schema.Boolean } })

const TaskPill = Html.component({
  name: 'TaskPill',
  props: Schema.Struct({ tasks: ShownTasks }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: TaskPillMessage,
}).make({
  init: () => ({ open: false }),
  update: { ChangedOpen: ($, { open }) => $.evolve({ open }) },
  view: (h, { open }) => {
    const { tasks } = h.props
    const label = tasks.current?.text ?? allDone

    return Popover(h, {
      props: { open, side: 'top', align: 'center', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => TaskPillMessage.ChangedOpen({ open: true }),
        RequestedClose: () => TaskPillMessage.ChangedOpen({ open: false }),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.span.class('task-pill').children(
          popover
            .trigger({
              element: h.button.class('worker-badge').attrs({
                type: 'button',
                'aria-label': `Tasks, ${progressText(tasks)}: ${label}`,
              }),
            })
            .children(
              h.span.class('task-label').children('Tasks'),
              h.span.class('truncate').attr('dir', 'auto').children(label),
              taskCount(h, tasks),
            ),
          popover
            .portal(h.div.class('usage-portal'))
            ?.children(
              popover
                .positioner(h.div.class('usage-positioner'))
                .children(
                  popover
                    .popup(h.div.class('menu task-popover'))
                    .children(
                      h.div
                        .class('environment-heading')
                        .children(popover.title(h.h2).children('Tasks'), taskCount(h, tasks)),
                      allTasks(h, tasks),
                    ),
                ),
            ),
        ),
    })
  },
})

export const taskSection = <M>(h: Html.H<M>, thread: ThreadDetail) => {
  const tasks = shownTasks(thread)

  return tasks && TaskSection(h, { key: `tasks-${thread.id}`, props: { tasks } })
}

export const taskPill = <M>(h: Html.H<M>, thread: ThreadDetail) => {
  const tasks = shownTasks(thread)

  return tasks && TaskPill(h, { key: `task-pill-${thread.id}`, props: { tasks } })
}
