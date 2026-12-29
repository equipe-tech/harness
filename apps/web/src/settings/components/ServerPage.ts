import type { ServerStatus } from '@harness/contracts/server-status'
import { Duration, Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetServerStatus } from '../../queries/GetServerStatus.ts'
import { CopyButton } from '../../workspace/components/CopyButton.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'

const RefreshServerStatus = Command.make('settings/RefreshServerStatus', { args: {} }, () =>
  GetServerStatus.invalidate().pipe(Effect.as(Component.noop)),
)

const ServerPageMessage = UiSchema.TaggedEnum({ ClickedRefresh: {} })

type H = Html.H<typeof ServerPageMessage.Type>

const sampled = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' })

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
      h.summary
        .class('settings-row')
        .children(
          h.span.class('settings-row-title settings-strong').children('Diagnostics'),
          h.span
            .class('settings-row-detail')
            .children(
              sample
                ? `Sampled at ${sampled.format(sample.sampledAt)}`
                : 'Waiting for first sample',
            ),
          icon(h, 'chevronDown'),
        ),
      h.dl
        .class('server-readings')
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
    )

const modes = {
  Desktop: { label: 'Desktop server', icon: 'screen' },
  Foreground: { label: 'Foreground server', icon: 'terminal' },
  Service: { label: 'Background server', icon: 'server' },
} as const

const overview = (h: H, status: ServerStatus) => {
  const mode = modes[status.mode]

  return h.section
    .class('settings-rows server-overview')
    .children(
      h.div
        .class('settings-row server-identity')
        .children(
          h.span.class('server-mark').children(icon(h, mode.icon)),
          h.div
            .class('settings-row-text')
            .children(
              h.h2.class('settings-section-title').children(mode.label),
              h.p
                .class('settings-row-detail settings-mono')
                .children(`127.0.0.1:${status.port}`, h.span.children(`PID ${status.pid}`)),
            ),
          h.span
            .class(badgeClass({}), 'server-running')
            .children(icon(h, 'circleCheck'), 'Running'),
        ),
      h.dl
        .class('server-facts')
        .children(
          fact(
            h,
            'Uptime',
            status.uptimeSeconds ? Duration.format(Duration.seconds(status.uptimeSeconds)) : '0s',
          ),
          fact(h, 'Active runs', status.activeRuns),
          fact(h, 'CPU (recent)', `${status.cpuPercent.toFixed(1)}%`),
          fact(h, 'Memory', memory(status.memoryBytes)),
        ),
      diagnostics(h, status),
    )
}

const terminalCommand = (h: H, name: string) => {
  const text = `harness service ${name}`

  return h.div
    .class('server-command')
    .children(
      h.span.attr('aria-hidden', 'true').children('$'),
      h.code.class('settings-mono').children(text),
      CopyButton(h, { key: name, props: { text, label: `Copy ${name} command` } }),
    )
}

const serviceActions = (
  h: H,
  { mode, startup }: ServerStatus,
  native: boolean,
  waiting: boolean,
) => {
  const action = (name: 'install' | 'restart' | 'uninstall', label: string) =>
    native
      ? h.a
          .class(
            buttonClass({
              variant: name === 'install' ? 'primary' : name === 'restart' ? 'secondary' : 'ghost',
              size: 'xs',
            }),
            'server-action',
          )
          .attrs({
            href: waiting ? undefined : `harness-service:${name}`,
            'aria-disabled': waiting ? 'true' : undefined,
          })
          .children(name === 'restart' && icon(h, 'retry'), label)
      : terminalCommand(h, name)

  return h.div
    .class(native ? 'server-actions' : 'server-commands')
    .children(
      mode === 'Service'
        ? [action('restart', 'Restart'), action('uninstall', 'Uninstall')]
        : action('install', startup === 'Enabled' ? 'Switch to service' : 'Install service'),
    )
}

const serviceDetail = (mode: ServerStatus['mode'], native: boolean) => {
  switch (mode) {
    case 'Service':
      return 'Runs continue after you quit the app. Restarting or uninstalling interrupts active runs. Those active in the last hour continue on the next server, up to five times for each message.'
    case 'Foreground':
      return 'Let active runs finish, then press Ctrl-C in the server terminal. Run this command to start Harness at login.'
    case 'Desktop':
      return native
        ? 'Start Harness at login and keep runs going after you quit the app.'
        : 'Let active runs finish, then quit the desktop app and run this command on the same machine.'
  }
}

const service = (h: H, status: ServerStatus, nativeControls: boolean, waiting: boolean) => {
  const native = nativeControls && status.mode !== 'Foreground'

  return h.section
    .class('settings-section')
    .children(
      h.h2
        .class('settings-section-title')
        .attr('id', 'server-service')
        .children('Background service'),
      status.startup === 'Unknown'
        ? h.p
            .class('settings-status')
            .children('Service status unavailable. Check your login session and refresh.')
        : status.startup === 'Unsupported'
          ? h.p
              .class('settings-status')
              .children('This system does not support a background service.')
          : h.div
              .class('settings-rows')
              .children(
                h.div
                  .class('settings-row')
                  .children(
                    h.span.class('settings-row-title settings-strong').children('Start at login'),
                    h.span.class('settings-row-title muted').children(status.startup),
                  ),
                h.div
                  .class('settings-row server-service')
                  .children(
                    h.p.class('settings-row-title').children(serviceDetail(status.mode, native)),
                    serviceActions(h, status, native, waiting),
                    !native &&
                      h.p
                        .class('settings-row-detail')
                        .children(
                          'Using a custom database? Set ',
                          h.code.class('settings-mono').children('HARNESS_DATABASE'),
                          ' to the same path first.',
                        ),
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
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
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
          ? [overview(h, status.value), service(h, status.value, nativeControls, status.waiting)]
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
