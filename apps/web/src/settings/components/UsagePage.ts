import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Dialog, Popover } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { WorkspaceClient, workspaceFailure } from '../../workspace/services/WorkspaceClient.ts'
import { movedItems } from '../item-order.ts'
import { providerIssue } from '../provider-diagnostics.ts'
import { Percentages, usageCards, UsagePreferences } from '../usage-preferences.ts'
import { UsageView } from '../usage-totals.ts'
import { segments } from './Segments.ts'
import { sidebarUsage } from './SidebarUsage.ts'
import { switchRow } from './SwitchRow.ts'
import { usageList } from './UsageCards.ts'
import { UsageHistory } from './UsageHistory.ts'

class RefreshUsage extends Command.Service<RefreshUsage>()('settings/RefreshUsage', {
  args: {},
  success: GetProviderUsage.success,
  error: WorkspaceError,
  invalidates: () => [GetProviderUsage],
  writes: (usage) => [GetProviderUsage.set({}, usage)],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return Effect.fnUntraced(function* () {
        const before = yield* GetProviderUsage.peek({})

        const result = yield* client
          .GetProviderUsage({ force: true })
          .pipe(Effect.mapError(workspaceFailure), Effect.result)

        const current = yield* GetProviderUsage.peek({})

        if (
          AsyncResult.isSuccess(current) &&
          current.value !== AsyncResult.getOrElse(before, () => undefined)
        ) {
          return current.value
        }

        return yield* Effect.fromResult(result)
      })
    }),
  )
}

const UsagePageMessage = UiSchema.TaggedEnum({
  ChangedDialog: { open: Schema.Boolean },
  ChangedOptions: { open: Schema.Boolean },
  ChangedSidebar: { sidebar: Schema.Boolean },
  ChangedSidebarPercentages: { sidebarPercentages: Schema.Boolean },
  HoveredAccount: { id: Schema.String },
  LeftAccount: {},
  PickedView: { view: UsageView },
  PickedPercentages: { percentages: Percentages },
  ToggledPin: { id: Schema.String },
  Reordered: { ids: Schema.Array(Schema.String), from: Schema.Number, to: Schema.Number },
  ClickedRefresh: {},
  RefreshFailed: {},
})

const UsagePageEvents = UiSchema.TaggedEnum({
  RequestedDialog: { open: Schema.Boolean },
  RequestedUsage: { usage: UsagePreferences },
  RequestedView: { view: UsageView },
})

type H = Html.H<typeof UsagePageMessage.Type>

const percentageSwitch = segments(
  Percentages,
  'Percentages',
  (percentages): typeof UsagePageMessage.Type =>
    UsagePageMessage.PickedPercentages({ percentages }),
)

const viewSwitch = segments(UsageView, 'View', (view): typeof UsagePageMessage.Type =>
  UsagePageMessage.PickedView({ view }),
)

const iconButton = buttonClass({ variant: 'ghost', size: 'sm', iconOnly: true })

const options = (h: H, preferences: UsagePreferences, open: boolean) =>
  Popover(h, {
    props: { open, side: 'bottom', align: 'end', sideOffset: 4, collisionPadding: 8 },
    onEmit: {
      RequestedOpen: () => UsagePageMessage.ChangedOptions({ open: true }),
      RequestedClose: () => UsagePageMessage.ChangedOptions({ open: false }),
      Settled: () => undefined,
    },
    view: (popover) =>
      h.div.children(
        popover
          .trigger({
            element: h.button.class(iconButton).attrs({
              type: 'button',
              'aria-label': 'Usage settings',
              title: 'Usage settings',
            }),
          })
          .children(icon(h, 'sliders')),
        popover.portal(h.div.class('usage-portal'))?.children(
          popover.positioner(h.div.class('usage-positioner')).children(
            popover.popup(h.div.class('menu usage-options')).children(
              popover.title(h.h3.class('visually-hidden')).children('Usage settings'),
              switchRow(h, {
                id: 'usage-sidebar',
                title: 'Summary in sidebar',
                detail: 'Show the tightest pinned window of each account.',
                checked: preferences.sidebar,
                toggled: (sidebar) => UsagePageMessage.ChangedSidebar({ sidebar }),
              }),
              switchRow(h, {
                id: 'usage-sidebar-percentages',
                title: 'Percentages in sidebar',
                detail: 'Show the number beside each account.',
                checked: preferences.sidebarPercentages,
                disabled: !preferences.sidebar,
                dimmed: !preferences.sidebar,
                toggled: (sidebarPercentages) =>
                  UsagePageMessage.ChangedSidebarPercentages({ sidebarPercentages }),
              }),
              h.div
                .class('settings-row')
                .children(
                  h.span.class('settings-row-title').children('Percentages'),
                  percentageSwitch(h, preferences.percentages),
                ),
            ),
          ),
        ),
      ),
  })

const changed = (preferences: UsagePreferences, patch: Partial<UsagePreferences>) =>
  UsagePageEvents.RequestedUsage({ usage: { ...preferences, ...patch } })

const UsagePageNoDeps = Html.component({
  name: 'UsagePage',
  props: Schema.Struct({
    now: Schema.NullOr(Schema.Number),
    surface: Schema.Literals(['Settings', 'Summary', 'Dialog']),
    view: UsageView,
    sidebarVisible: Schema.Boolean,
    preferences: UsagePreferences,
    saved: Schema.Boolean,
  }),
  model: Schema.Struct({
    options: Schema.Boolean,
    failed: Schema.Boolean,
    hovered: Schema.NullOr(Schema.String),
  }),
  message: UsagePageMessage,
  events: UsagePageEvents,
  queries: {
    usage: {
      query: GetProviderUsage,
      args: ({ props }) =>
        props.surface !== 'Summary' || (props.sidebarVisible && props.preferences.sidebar)
          ? {}
          : undefined,
    },
  },
}).make({
  init: () => ({ options: false, failed: false, hovered: null }),
  update: {
    ChangedDialog: ($, { open }) =>
      $.evolve({ options: false, hovered: null }).emit(UsagePageEvents.RequestedDialog({ open })),
    ChangedOptions: ($, { open }) => $.evolve({ options: open }),
    ChangedSidebar: ($, { sidebar }) => $.emit(changed($.props.preferences, { sidebar })),
    ChangedSidebarPercentages: ($, { sidebarPercentages }) =>
      $.emit(changed($.props.preferences, { sidebarPercentages })),
    HoveredAccount: ($, { id }) => $.evolve({ hovered: id }),
    LeftAccount: ($) => $.evolve({ hovered: null }),
    PickedView: ($, { view }) => $.emit(UsagePageEvents.RequestedView({ view })),
    PickedPercentages: ($, { percentages }) =>
      $.emit(changed($.props.preferences, { percentages })),
    ToggledPin: ($, { id }) => {
      const { usage } = $.queries
      const { preferences, now } = $.props

      if (!AsyncResult.isSuccess(usage)) {
        return $.model
      }

      const { selected, cards } = usageCards(usage.value.accounts, preferences, now)

      if (!cards.some(({ windows }) => windows.some((window) => window.id === id))) {
        return $.model
      }

      const pins = selected.includes(id) ? selected.filter((pin) => pin !== id) : [...selected, id]

      return $.emit(changed(preferences, { pins }))
    },
    Reordered: ($, { ids, from, to }) =>
      $.emit(
        changed($.props.preferences, {
          order: movedItems($.props.preferences.order, ids, from, to),
        }),
      ),
    ClickedRefresh: ($) =>
      $.queries.usage.waiting
        ? $.model
        : $.evolve({ failed: false }).run(
            RefreshUsage.make({}).pipe(
              Command.match({
                onSuccess: () => Component.noop,
                onFailure: () => UsagePageMessage.RefreshFailed(),
              }),
            ),
          ),
    RefreshFailed: ($) => $.evolve({ failed: true }),
  },
  view: (h, model) => {
    const { preferences, now, surface, saved, view } = h.props
    const { usage } = h.queries

    const data = usageCards(
      AsyncResult.isSuccess(usage) ? usage.value.accounts : [],
      preferences,
      now,
    )

    const busy = usage.waiting || h.patched.usage || h.isRunning(RefreshUsage)

    const actions = () => [
      h.button
        .key('refresh')
        .class(iconButton, 'usage-refresh')
        .attrs({
          type: 'button',
          'aria-label': 'Refresh usage',
          title: 'Refresh usage',
          'aria-busy': `${busy}`,
        })
        .disabled(busy)
        .on('click', UsagePageMessage.ClickedRefresh())
        .children(icon(h, 'retry')),
      options(h, preferences, model.options),
    ]

    const report = () =>
      h.div.class('usage-body').children(
        model.failed &&
          h.p
            .class('settings-status')
            .attr('role', 'alert')
            .children('Could not refresh usage. Try again.'),
        surface !== 'Settings' &&
          !saved &&
          h.p
            .class('settings-status')
            .attr('role', 'alert')
            .children('Your settings were not saved.'),
        AsyncResult.isSuccess(usage) &&
          usage.value.issues?.map((issue) =>
            h.p
              .key(issue.provider)
              .class('settings-row-detail provider-diagnostic')
              .children(`${issue.provider} · ${providerIssue(issue)}`),
          ),
        AsyncResult.isFailure(usage)
          ? h.p
              .class('settings-status')
              .attr('role', 'alert')
              .children('Could not load usage. Refresh to try again.')
          : AsyncResult.isInitial(usage)
            ? h.p.class('settings-status').attr('role', 'status').children('Loading usage…')
            : data.cards.length === 0
              ? h.p
                  .class('settings-status')
                  .children('Connect a provider account to see its usage.')
              : usageList(h, data, now, {
                  toggled: (id) => UsagePageMessage.ToggledPin({ id }),
                  reordered: (ids, from, to) => UsagePageMessage.Reordered({ ids, from, to }),
                }),
      )

    if (surface === 'Settings') {
      return h.div
        .class('settings-page usage-page')
        .children(
          h.div
            .class('usage-layout')
            .children(
              h.h1.class('settings-title').children('Usage'),
              viewSwitch(h, view),
              view === 'Limits'
                ? [h.div.key('controls').class('usage-controls').children(actions()), report()]
                : UsageHistory(h, { key: 'usage-history', props: { now, metric: view } }),
            ),
        )
    }

    return Dialog(h, {
      props: { open: surface === 'Dialog' },
      onEmit: {
        RequestedOpen: () => UsagePageMessage.ChangedDialog({ open: true }),
        RequestedClose: () => UsagePageMessage.ChangedDialog({ open: false }),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class('dialog-host').children(
          preferences.sidebar &&
            sidebarUsage(
              h,
              {
                data,
                now,
                percentages: preferences.sidebarPercentages,
                hovered: model.hovered,
              },
              {
                hovered: (id) => UsagePageMessage.HoveredAccount({ id }),
                left: UsagePageMessage.LeftAccount(),
                opened: UsagePageMessage.ChangedDialog({ open: true }),
              },
            ),
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dialog-backdrop')),
            dialog.viewport(h.div.class('dialog-viewport')).children(
              dialog.popup(h.div.class('dialog usage-dialog')).children(
                h.div.class('dialog-header usage-heading').children(
                  dialog.title(h.h2.class('dialog-title')).children('Usage'),
                  actions(),
                  dialog
                    .initialFocus(dialog.close(h.button.class(iconButton)))
                    .attr('aria-label', 'Close usage')
                    .children(icon(h, 'close')),
                ),
                h.div.class('dialog-body').children(report()),
              ),
            ),
          ),
        ),
    })
  },
})

export const UsagePage = UsagePageNoDeps.pipe(
  Component.provide(
    Layer.merge(GetProviderUsage.layer, RefreshUsage.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
