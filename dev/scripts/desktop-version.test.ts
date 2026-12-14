import { expect, test } from 'bun:test'

import { desktopVersion } from './desktop-version.ts'

test('the first desktop version starts at zero and only stable tags count', () => {
  expect(desktopVersion('minor', '')).toBe('0.1.0')

  const tags = 'v1.10.3\nv1.9.7\nv2.0.0-rc.1\nv2.0.0+test\n3.0.0\nrelease'

  expect(desktopVersion('patch', tags)).toBe('1.10.4')
  expect(desktopVersion('minor', tags)).toBe('1.11.0')
  expect(desktopVersion('major', tags)).toBe('2.0.0')
  expect(() => desktopVersion('nightly', tags)).toThrow()
})
