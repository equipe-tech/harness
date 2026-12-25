import { Schema } from 'effect'

export const CheckoutDefaults = Schema.Struct({
  newWorktree: Schema.Boolean,
  fromRemote: Schema.Boolean,
})

export type CheckoutDefaults = typeof CheckoutDefaults.Type

export const initialCheckoutDefaults: CheckoutDefaults = { newWorktree: true, fromRemote: false }
