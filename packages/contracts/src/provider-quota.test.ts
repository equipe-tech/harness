import { expect, test } from 'bun:test'

import { claudeModelFamily, quotaAppliesToModel } from './provider-quota.ts'

test('keeps duration, shared and unrecognized windows account-wide', () => {
  expect(quotaAppliesToModel(300, 'gpt-6-luna')).toBe(true)
  expect(quotaAppliesToModel('five_hour', 'opus')).toBe(true)
  expect(quotaAppliesToModel('seven_day', 'default')).toBe(true)
  expect(quotaAppliesToModel('seven_day_oauth_apps', 'claude-fable-5-2')).toBe(true)
  expect(quotaAppliesToModel('seven_day_unknown', 'claude-sonnet-5-5')).toBe(true)
})

test('recognizes Claude family display names without guessing an unknown plan scope', () => {
  expect(claudeModelFamily('Claude Fable 5.2')).toBe('fable')
  expect(claudeModelFamily('Opus 5.5')).toBe('opus')
  expect(claudeModelFamily('Other models')).toBeUndefined()
})

test('matches a weekly family across aliases, versions and dated Claude models', () => {
  expect(quotaAppliesToModel('seven_day_fable', 'claude-fable-5-2')).toBe(true)
  expect(quotaAppliesToModel('seven_day_opus', 'opus')).toBe(true)
  expect(quotaAppliesToModel('seven_day_sonnet', 'sonnet[1m]')).toBe(true)
  expect(quotaAppliesToModel('seven_day_sonnet', 'claude-sonnet-4-5-20250929')).toBe(true)
  expect(quotaAppliesToModel('seven_day_haiku', 'claude-3-5-haiku-20241022')).toBe(true)
})

test('does not infer a weekly family from an unrelated or ambiguous model', () => {
  expect(quotaAppliesToModel('seven_day_opus', 'claude-sonnet-5-5')).toBe(false)
  expect(quotaAppliesToModel('seven_day_fable', 'default')).toBe(false)
  expect(quotaAppliesToModel('seven_day_sonnet', 'not-sonnet')).toBe(false)
  expect(quotaAppliesToModel('seven_day_opus', 'claude-opuscule')).toBe(false)
})
