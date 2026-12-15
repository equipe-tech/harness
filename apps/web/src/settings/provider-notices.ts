import type { ProviderUsage } from '@harness/contracts/provider-account'
import { ProviderName } from '@harness/contracts/provider-account'

import { clientName } from './provider-diagnostics.ts'
import { accountReturn, currentWindows, quotaWhen } from './quota-window.ts'
import type { resetFormat } from './quota-window.ts'

type ProviderNotice = {
  readonly key: string
  readonly text: string
  readonly signIn: ProviderName | null
}

const noticesFor = (
  usage: ProviderUsage,
  provider: ProviderName,
  now: number | null,
  format?: ReturnType<typeof resetFormat>,
): ReadonlyArray<ProviderNotice> => {
  const accounts = usage.accounts.filter((account) => account.provider === provider)
  const issue = usage.issues?.find((item) => item.provider === provider)

  const incompatible =
    issue?.status === 'Incompatible'
      ? issue
      : accounts.find(({ health }) => health?.status === 'Incompatible')?.health

  const returns = accounts.map(({ windows }) => accountReturn(currentWindows(windows, now)))
  const first = Math.min(...returns.map((at) => at ?? Infinity))
  const stopped = accounts.length > 0 && returns.every((at) => at !== null)

  return [
    ...accounts
      .filter(({ health }) => health?.status === 'SignedOut')
      .map((account) => ({
        key: `signed-out-${account.provider}-${account.id}`,
        text: `Your ${provider} sign-in for ${account.label} expired. Sign in so threads that use it can run again.`,
        signIn: provider,
      })),
    ...(incompatible
      ? [
          {
            key: `incompatible-${provider}`,
            text: `${clientName(provider, incompatible.version)} is incompatible with Harness. Update it so ${provider} threads can run.`,
            signIn: null,
          },
        ]
      : []),
    ...(stopped
      ? [
          {
            key: `limit-${provider}`,
            text: [
              `Every ${provider} account reached its usage limit.`,
              now !== null && `The first one is back ${quotaWhen(first, now, format)}.`,
            ]
              .filter(Boolean)
              .join(' '),
            signIn: null,
          },
        ]
      : []),
  ]
}

export const providerNotices = (
  usage: ProviderUsage,
  now: number | null,
  format?: ReturnType<typeof resetFormat>,
) => ProviderName.literals.flatMap((provider) => noticesFor(usage, provider, now, format))
