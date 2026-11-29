import { expect, test } from 'bun:test'
import { parseAutoCompactWindow } from '../src/utils/autoCompactWindow.js'

test.each([
  [' auto ', 'auto'], ['AUTO', 'auto'], ['100k', 100_000], ['500K', 500_000],
  ['200000', 200_000], ['100,000', 100_000], ['100_000', 100_000],
  ['200', 200_000], ['100.5k', 100_500], ['1m', 1_000_000],
] as const)('parses --autocompact %s', (value, expected) => {
  expect(parseAutoCompactWindow(value)).toBe(expected)
})

test.each(['', 'off', '99k', '99999', '1001', '100wordsk', 'Infinity', '1e20'])('rejects --autocompact %s', value => {
  expect(parseAutoCompactWindow(value)).toBeUndefined()
})
