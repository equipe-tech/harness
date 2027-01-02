import type { ServerStatus } from '@harness/contracts/server-status'

type Linger = 'Enabled' | 'Disabled' | 'Unknown'

type Service = Pick<ServerStatus, 'startup'> & { readonly mode: ServerStatus['mode'] | 'Unknown' }

export const parseLinger = (output = ''): Linger => {
  switch (output.trim()) {
    case 'yes':
      return 'Enabled'
    case 'no':
      return 'Disabled'
    default:
      return 'Unknown'
  }
}

const logout = { Enabled: 'KeepsRunning', Disabled: 'Stops', Unknown: 'Unknown' } as const
const reboot = { Enabled: 'Starts', Disabled: 'WaitsForLogin', Unknown: 'Unknown' } as const

const afterReboot = (startup: Service['startup'], linger: Linger) => {
  switch (startup) {
    case 'Enabled':
      return reboot[linger]
    case 'Disabled':
      return 'DoesNotStart' as const
    default:
      return reboot.Unknown
  }
}

const unsupported =
  'Harness has no user service on this host. Ask its owner what starts and stops this server.'

const unconfirmed =
  'Could not confirm that the user service runs this server. Check its process and active runs before any change.'

const startupActions: Partial<Record<Service['startup'], string>> = {
  Disabled: 'The service does not start on its own. Run `harness service install` to enable it.',
  Unknown: 'Could not verify the startup registration. Check the user service manager on the host.',
}

const lingerActions: Partial<Record<Linger, string>> = {
  Disabled:
    'User lingering is off. An administrator can turn it on with `loginctl enable-linger USER`.',
  Unknown:
    'Could not verify user lingering. On Linux, check `loginctl show-user "$(id -un)" --property=Linger`.',
}

const actions = ({ mode, startup }: Service, linger: Linger) =>
  startup === 'Unsupported'
    ? [unsupported]
    : [mode === 'Service' ? startupActions[startup] : unconfirmed, lingerActions[linger]].filter(
        (action) => action !== undefined,
      )

export const serviceAvailability = (service: Service, linger: Linger) => ({
  expected: {
    afterLogout: service.mode === 'Service' ? logout[linger] : logout.Unknown,
    afterReboot: afterReboot(service.startup, linger),
  },
  actions: actions(service, linger),
})

const outcomes = {
  KeepsRunning: 'keeps running',
  Stops: 'stops with the last session',
  Starts: 'starts without a login',
  WaitsForLogin: 'starts at the next login',
  DoesNotStart: 'does not start',
  Unknown: 'not verified',
}

export const availabilityText = (service: Service, linger: Linger) => {
  const { expected, actions: steps } = serviceAvailability(service, linger)

  return [
    `Expected after logout: ${outcomes[expected.afterLogout]}`,
    `Expected after a reboot: ${outcomes[expected.afterReboot]}`,
    ...steps,
  ].join('\n')
}
