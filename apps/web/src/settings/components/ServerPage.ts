import type { ServerStatus } from '@harness/contracts/server-status'
import { Duration, Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetServerStatus } from '../../queries/GetServerStatus.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'

const RefreshServerStatus = Command.make('settings/RefreshServerStatus', { args: {} }, () =>
  GetServerStatus.invalidate().pipe(Effect.as(Component.noop)),
)

const ServerPageMessage = UiSchema.TaggedEnum({ ClickedRefresh: {} })

type H = Html.H<typeof ServerPageMessage.Type>

const sampled = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })

const memory = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MiB`

const fact = (h: H, label: string, value: string | number) =>
  h.div.children(
    h.dt.class('settings-row-detail').children(label),
    h.dd.class('settings-row-title settings-strong').children(String(value)),
  )

const diagnostics = (h: H, { heapBytes, port, diagnostics: sample }: ServerStatus) =>
  h.details
    .class('server-diagnostics')
    .children(
      h.summary.class('settings-row-title').children('Diagnostics'),
      h.dl
        .class('server-facts')
        .children(
          fact(h, 'Port', port),
          fact(h, 'Heap used', memory(heapBytes)),
          sample !== null && [
            fact(h, 'Peak event loop lag', `${sample.loopLagMaxMs} ms`),
            fact(h, 'Free disk space', `${(sample.diskFreeBytes / 1024 ** 3).toFixed(1)} GiB`),
            fact(h, 'Child processes', sample.childProcesses),
            fact(h, 'Child memory', memory(sample.childMemoryBytes)),
          ],
        ),
      h.p
        .class('settings-row-detail')
        .children(
          sample === null
            ? 'No diagnostic sample yet.'
            : `Last diagnostic sample: ${sampled.format(sample.sampledAt)}`,
        ),
    )

const overview = (h: H, status: ServerStatus, waiting: boolean) =>
  h.div
    .class('settings-rows')
    .children(
      h.dl
        .class('server-facts')
        .children(
          fact(h, 'Status', waiting ? 'Checking…' : 'Running'),
          fact(h, 'Execution mode', status.mode === 'Service' ? 'Background service' : status.mode),
          fact(h, 'Start at login', status.startup),
          fact(h, 'PID', status.pid),
          fact(
            h,
            'Uptime',
            status.uptimeSeconds === 0
              ? '0s'
              : Duration.format(Duration.seconds(status.uptimeSeconds)),
          ),
          fact(h, 'Memory', memory(status.memoryBytes)),
          fact(h, 'CPU (recent)', `${status.cpuPercent.toFixed(1)}%`),
          fact(h, 'Active runs', status.activeRuns),
        ),
      diagnostics(h, status),
    )

const serviceActions = (
  h: H,
  { mode, startup }: ServerStatus,
  native: boolean,
  waiting: boolean,
) => {
  const action = (name: 'install' | 'restart' | 'uninstall', label: string) =>
    native
      ? h.a
          .class(buttonClass({ variant: 'secondary', size: 'xs' }), 'server-action')
          .attrs({
            href: waiting ? undefined : `harness-service:${name}`,
            'aria-disabled': waiting ? 'true' : undefined,
          })
          .children(label)
      : h.code.class('settings-mono settings-row-title').children(`harness service ${name}`)

  return h.div
    .class('server-actions')
    .children(
      mode === 'Service'
        ? [action('restart', 'Restart'), action('uninstall', 'Uninstall')]
        : action('install', startup === 'Enabled' ? 'Switch to service' : 'Install service'),
    )
}

const serviceDetail = (mode: ServerStatus['mode'], native: boolean) => {
  switch (mode) {
    case 'Service':
      return 'The server runs independently of the desktop app. Restarting or uninstalling interrupts active runs.'
    case 'Foreground':
      return 'Wait for active runs to finish, then stop the server with Ctrl-C in its terminal before installing the service.'
    case 'Desktop':
      return native
        ? 'Switch to a service to keep runs going after you quit the desktop app.'
        : 'Wait for active runs to finish, then quit the desktop app before installing the service.'
  }
}

const service = (h: H, status: ServerStatus, nativeControls: boolean, waiting: boolean) => {
  const native = nativeControls && status.mode !== 'Foreground'

  return h.section
    .class('settings-section')
    .children(
      h.h2.class('settings-section-title').children('Background service'),
      status.startup === 'Unsupported'
        ? h.p
            .class('settings-status')
            .children('This system does not support a background service.')
        : h.div
            .class('settings-rows')
            .children(
              h.div
                .class('settings-row server-service')
                .children(
                  h.p.class('settings-row-title').children(serviceDetail(status.mode, native)),
                  serviceActions(h, status, native, waiting),
                ),
              !native &&
                h.p
                  .class('settings-row settings-row-detail server-cli')
                  .children(
                    'Run the command on the server host. For a custom database, first run ',
                    h.code
                      .class('settings-mono')
                      .children('export HARNESS_DATABASE=/path/to/threads.sqlite'),
                    ' with the same database path as the server.',
                  ),
            ),
    )
}

export const ServerPageNoDeps = Html.component({
  name: 'ServerPage',
  props: Schema.Struct({ live: Schema.Boolean, nativeControls: Schema.Boolean }),
  model: Schema.Struct({}),
  message: ServerPageMessage,
  queries: {
    status: {
      query: GetServerStatus,
      args: ({ props }) => (props.live ? {} : undefined),
      dropPrevious: true,
      restore: false,
    },
  },
}).make({
  init: () => ({}),
  update: {
    ClickedRefresh: ($) =>
      !$.props.live || $.queries.status.waiting ? $.model : $.run(RefreshServerStatus.make({})),
  },
  view: (h) => {
    const { live, nativeControls } = h.props
    const { status } = h.queries

    return h.div.class('settings-page').children(
      h.div.class('settings-section-header').children(
        h.h1.class('settings-title').children('Server'),
        live &&
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'sm' }))
            .attrs({
              type: 'button',
              'aria-label': 'Refresh server status',
              'aria-busy': `${status.waiting}`,
            })
            .disabled(status.waiting)
            .on('click', ServerPageMessage.ClickedRefresh())
            .children(icon(h, 'retry'), 'Refresh'),
      ),
      !live
        ? h.p.class('settings-status').children('Server status requires a live workspace.')
        : AsyncResult.isSuccess(status)
          ? [
              overview(h, status.value, status.waiting),
              service(h, status.value, nativeControls, status.waiting),
            ]
          : AsyncResult.isFailure(status)
            ? h.p
                .class('settings-status')
                .attr('role', 'alert')
                .children('Server status unavailable. Refresh to try again.')
            : h.p
                .class('settings-status')
                .attr('role', 'status')
                .children('Checking server status…'),
    )
  },
})

export const ServerPage = ServerPageNoDeps.pipe(
  Component.provide(GetServerStatus.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
