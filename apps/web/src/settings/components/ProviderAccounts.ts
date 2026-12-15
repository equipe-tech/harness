import type { AccountUsage, ProviderName } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'
import type { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { icon, providerIcon } from '#components/Icon'

import { accountOrigin } from '../provider-diagnostics.ts'
import {
  accountReset,
  accountReturn,
  currentWindows,
  quotaClock,
  quotaColumnLabel,
  quotaResetLabel,
  quotaResetTitle,
  quotaWindowName,
} from '../quota-window.ts'
import { accountKey } from '../usage-preferences.ts'
import { accountMenu } from './AccountMenu.ts'
import type { AccountAction } from './AccountMenu.ts'
import { quotaBar, quotaTicks } from './QuotaMeter.ts'

type ProviderAccounts<M> = {
  readonly provider: ProviderName
  readonly accounts: ReadonlyArray<AccountUsage>
  readonly empty: string
  readonly note: string | undefined
  readonly now: number | null
  readonly live: boolean
  readonly busy: boolean
  readonly menu: string | null
  readonly expanded: ReadonlyArray<string>
  readonly added: M
  readonly changedMenu: (key: string | null) => M
  readonly picked: (account: AccountUsage, action: AccountAction) => M
  readonly toggled: (key: string) => M
}

type Column = {
  readonly key: string
  readonly label: string
}

const unreadable = new Set(['Unavailable', 'RateLimited', 'Unsupported'])

const columnsOf = (accounts: ReadonlyArray<AccountUsage>, now: number | null) => {
  const columns = new Map<string, Column>()

  for (const { windows } of accounts) {
    for (const { window } of currentWindows(windows, now)) {
      const key = String(window)

      if (!columns.has(key)) {
        columns.set(key, { key, label: `${quotaColumnLabel(window)} used` })
      }
    }
  }

  return [...columns.values()]
}

const accountStatus = (account: AccountUsage, windows: ReadonlyArray<Quota>) => {
  const status = account.health?.status

  if (status === 'SignedOut') {
    return { text: 'Signed out', alert: true }
  }

  if (status === 'Incompatible') {
    return { text: 'Incompatible CLI', alert: true }
  }

  if (accountReturn(windows) !== null) {
    return { text: 'Limit reached', alert: true }
  }

  return account.health?.plan ? { text: account.health.plan, alert: false } : null
}

const meterCell = <M>(h: Html.H<M>, column: Column, quota: Quota | undefined) =>
  h.span
    .key(column.key)
    .class('account-meter')
    .attr('data-limit', quota && quota.usedPercent >= 100 ? '' : undefined)
    .children(
      quota && [
        h.span.class('visually-hidden').children(`${column.label} `),
        quotaTicks(h, quota.usedPercent),
        h.span.class('account-percent').children(`${quota.usedPercent}%`),
      ],
    )

const resetCell = <M>(h: Html.H<M>, windows: ReadonlyArray<Quota>, now: number | null) => {
  const blocked = accountReturn(windows)
  const at = blocked ?? accountReset(windows)

  return h.span
    .key('resets')
    .class('account-reset')
    .attr('data-limit', blocked === null ? undefined : '')
    .attr('title', at === null ? undefined : quotaResetTitle(at))
    .children(
      at !== null &&
        now !== null && [
          h.span.class('visually-hidden').children('Resets '),
          quotaResetLabel(at, now),
        ],
    )
}

const meters = <M>(
  h: Html.H<M>,
  account: AccountUsage,
  windows: ReadonlyArray<Quota>,
  columns: ReadonlyArray<Column>,
  now: number | null,
) => {
  const status = account.health?.status

  if (status === 'SignedOut' || status === 'Incompatible') {
    return []
  }

  if (status !== undefined && unreadable.has(status)) {
    return h.span.class('account-unavailable').children('Usage unavailable')
  }

  return windows.length === 0
    ? []
    : [
        ...columns.map((column) =>
          meterCell(
            h,
            column,
            windows.find(({ window }) => String(window) === column.key),
          ),
        ),
        resetCell(h, windows, now),
      ]
}

const windowLine = <M>(h: Html.H<M>, quota: Quota, now: number | null, owner: string) => {
  const name = quotaWindowName(quota.window)

  return h.div
    .key(String(quota.window))
    .class('account-window')
    .children(
      h.span.class('account-window-name').children(name),
      h.span
        .class('quota')
        .attr('data-limit', quota.usedPercent >= 100 ? '' : undefined)
        .children(
          quotaBar(h, quota.usedPercent, `${owner} ${name}`),
          h.span.class('quota-percent').children(`${quota.usedPercent}%`),
          h.span
            .class('quota-reset')
            .attr('title', quotaResetTitle(quota.resetsAt))
            .children(`Resets ${quotaClock(quota.resetsAt, now)}`),
        ),
    )
}

type Row = {
  readonly account: AccountUsage
  readonly index: number | null
  readonly title: string
  readonly key: string
  readonly open: boolean
  readonly details: string
}

const identity = <M>(h: Html.H<M>, row: Row, windows: ReadonlyArray<Quota>) => {
  const status = accountStatus(row.account, windows)
  const isDefault = row.index === 0

  return h.div.class('account-identity').children(
    h.span.class('account-tile').children(providerIcon(h, row.account.provider)),
    h.div.class('account-name').children(
      h.span.class('account-email truncate').attr('title', row.title).children(row.title),
      (status || isDefault) &&
        h.span.class('account-plan').children(
          status &&
            h.span
              .class('account-status')
              .attr('data-alert', status.alert ? '' : undefined)
              .children(status.text),
          isDefault && h.span.class(badgeClass({ size: 'sm' })).children('Default'),
        ),
    ),
  )
}

const actions = <M>(h: Html.H<M>, row: Row, options: ProviderAccounts<M>) =>
  h.div.class('account-actions').children(
    options.live &&
      row.index !== null &&
      accountMenu(h, {
        id: `account-menu-${row.account.provider.toLowerCase()}-${row.index}`,
        label: row.account.label,
        open: !options.busy && options.menu === row.key,
        isDefault: row.index === 0,
        busy: options.busy,
        changedOpen: (opened) => options.changedMenu(opened ? row.key : null),
        picked: (action) => options.picked(row.account, action),
      }),
    h.button
      .class(`${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })} account-expand`)
      .attrs({
        type: 'button',
        'aria-label': `Details for ${row.title}`,
        'aria-expanded': row.open ? 'true' : 'false',
        'aria-controls': row.details,
      })
      .on('click', options.toggled(row.key))
      .children(icon(h, row.open ? 'chevronUp' : 'chevronDown')),
  )

const accountRow = <M>(
  h: Html.H<M>,
  account: AccountUsage,
  index: number | null,
  columns: ReadonlyArray<Column>,
  options: ProviderAccounts<M>,
) => {
  const windows = currentWindows(account.windows, options.now)
  const key = index === null ? `unlisted-${account.provider}` : accountKey(account)

  const row = {
    account,
    index,
    key,
    title: index === null ? 'Unlisted account' : account.label,
    open: options.expanded.includes(key),
    details: `account-details-${account.provider.toLowerCase()}-${index ?? 'unlisted'}`,
  }

  return h.li
    .key(key)
    .class('account-entry')
    .attr('data-expanded', row.open ? '' : undefined)
    .children(
      h.div
        .class('account-line')
        .children(
          identity(h, row, windows),
          h.div.class('account-meters').children(meters(h, account, windows, columns, options.now)),
          actions(h, row, options),
        ),
      row.open &&
        h.div
          .class('account-details')
          .attr('id', row.details)
          .children(
            windows.map((quota) => windowLine(h, quota, options.now, row.title)),
            h.p.class('account-origin').children(accountOrigin(account, options.now)),
          ),
    )
}

const accountCount = (count: number) => `${count} ${count === 1 ? 'account' : 'accounts'}`

export const providerAccounts = <M>(h: Html.H<M>, options: ProviderAccounts<M>) => {
  const listed = options.accounts.filter(({ id }) => id !== '')
  const unlisted = options.accounts.filter(({ id }) => id === '')
  const columns = columnsOf(options.accounts, options.now)

  return h.div.class('account-table').children(
    h.div.class('account-table-top').children(
      h.span.class('account-count').children(accountCount(options.accounts.length)),
      options.live &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({ type: 'button', 'aria-label': `Add ${options.provider} account` })
          .disabled(options.busy)
          .on('click', options.added)
          .children(icon(h, 'plus')),
    ),
    options.note && h.p.class('account-table-note').children(options.note),
    options.accounts.length === 0
      ? h.p.class('account-table-note').children(options.empty)
      : [
          h.div
            .class('account-columns')
            .attr('aria-hidden', 'true')
            .children(
              h.span.class('account-identity account-heading').children('Account'),
              h.div.class('account-meters').children(
                columns.map((column) =>
                  h.span.key(column.key).class('account-meter').children(column.label),
                ),
                columns.length > 0 && h.span.class('account-reset').children('Resets'),
              ),
              h.span.class('account-actions'),
            ),
          h.ul.class('account-rows').children(
            listed.map((account, index) => accountRow(h, account, index, columns, options)),
            unlisted.map((account) => accountRow(h, account, null, columns, options)),
          ),
        ],
  )
}
