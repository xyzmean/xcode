import { expect, test } from 'bun:test'
import { matchWildcardPattern } from '../src/utils/permissions/shellRuleMatching.js'

test('shell wildcards preserve anchoring, escapes, optional arguments and multiline matching', () => {
  expect(matchWildcardPattern('git *', 'git')).toBe(true)
  expect(matchWildcardPattern('git *', 'git rm x')).toBe(true)
  expect(matchWildcardPattern('git *', 'gitx')).toBe(false)
  expect(matchWildcardPattern('* run *', 'npm run')).toBe(false)
  expect(matchWildcardPattern('one*two*three', 'one\n line two\nthree')).toBe(true)
  expect(matchWildcardPattern('abc*abc', 'abc')).toBe(false)
  expect(matchWildcardPattern('ab*bc*cd', 'abcd')).toBe(false)
  expect(matchWildcardPattern(String.raw`abc\*\\*`, 'abc*\\more')).toBe(true)
  expect(matchWildcardPattern(String.raw`abc\*\\*`, 'abc\\more')).toBe(false)
  expect(matchWildcardPattern('GET-*Ä*', 'get-ä-tool', true)).toBe(true)
  expect(matchWildcardPattern('S*', 'ſs', true)).toBe(false)
})

test('a long non-match with overlapping wildcard segments returns promptly', () => {
  const pattern = `*${'a*'.repeat(20)}x*end`
  expect(matchWildcardPattern(pattern, `${'a'.repeat(80_000)}end`)).toBe(false)
})
