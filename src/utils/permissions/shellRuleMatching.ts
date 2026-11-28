/**
 * Shared permission rule matching utilities for shell tools.
 *
 * Extracts common logic for:
 * - Parsing permission rules (exact, prefix, wildcard)
 * - Matching commands against rules
 * - Generating permission suggestions
 */

import type { PermissionUpdate } from './PermissionUpdateSchema.js'

// Match the previous non-Unicode RegExp /i semantics, including its treatment
// of UTF-16 code units and the non-ASCII-to-ASCII folding exception.
function foldCase(value: string): string {
  if (/^[\x00-\x7f]*$/.test(value)) return value.toUpperCase()
  const result: string[] = []
  for (let i = 0; i < value.length; ++i) {
    const char = value[i]!
    const upper = char.toUpperCase()
    result.push(
      upper.length !== 1 ||
        (char.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128)
        ? char
        : upper,
    )
  }
  return result.join('')
}

/**
 * Parsed permission rule discriminated union.
 */
export type ShellPermissionRule =
  | {
      type: 'exact'
      command: string
    }
  | {
      type: 'prefix'
      prefix: string
    }
  | {
      type: 'wildcard'
      pattern: string
    }

/**
 * Extract prefix from legacy :* syntax (e.g., "npm:*" -> "npm")
 * This is maintained for backwards compatibility.
 */
export function permissionRuleExtractPrefix(
  permissionRule: string,
): string | null {
  const match = permissionRule.match(/^(.+):\*$/)
  return match?.[1] ?? null
}

/**
 * Check if a pattern contains unescaped wildcards (not legacy :* syntax).
 * Returns true if the pattern contains * that are not escaped with \ or part of :* at the end.
 */
export function hasWildcards(pattern: string): boolean {
  // If it ends with :*, it's legacy prefix syntax, not wildcard
  if (pattern.endsWith(':*')) {
    return false
  }
  // Check for unescaped * anywhere in the pattern
  // An asterisk is unescaped if it's not preceded by a backslash,
  // or if it's preceded by an even number of backslashes (escaped backslashes)
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') {
      // Count backslashes before this asterisk
      let backslashCount = 0
      let j = i - 1
      while (j >= 0 && pattern[j] === '\\') {
        backslashCount++
        j--
      }
      // If even number of backslashes (including 0), the asterisk is unescaped
      if (backslashCount % 2 === 0) {
        return true
      }
    }
  }
  return false
}

/**
 * Match a command against a wildcard pattern.
 * Wildcards (*) match any sequence of characters.
 * Use \* to match a literal asterisk character.
 * Use \\ to match a literal backslash.
 *
 * @param pattern - The permission rule pattern with wildcards
 * @param command - The command to match against
 * @returns true if the command matches the pattern
 */
export function matchWildcardPattern(
  pattern: string,
  command: string,
  caseInsensitive = false,
): boolean {
  const trimmed = pattern.trim()
  const segments: string[] = []
  let literal = ''
  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i]!
    const next = trimmed[i + 1]
    if (char === '\\' && (next === '*' || next === '\\')) {
      literal += next
      i++
    } else if (char === '*') {
      segments.push(caseInsensitive ? foldCase(literal) : literal)
      literal = ''
    } else {
      literal += char
    }
  }
  segments.push(caseInsensitive ? foldCase(literal) : literal)

  const value = caseInsensitive ? foldCase(command) : command
  const prefix = segments[0]!
  if (segments.length === 1) return value === prefix
  const suffix = segments[segments.length - 1]!
  // Preserve prefix-rule behavior for a single trailing space + wildcard.
  if (
    segments.length === 2 &&
    suffix === '' &&
    prefix.endsWith(' ') &&
    value === prefix.slice(0, -1)
  ) {
    return true
  }

  const end = value.length - suffix.length
  if (prefix.length > end || !value.startsWith(prefix) || !value.endsWith(suffix)) {
    return false
  }

  // Place each interior literal as early as possible, reserving the suffix.
  // A later placement can't help the next segment, so no backtracking is needed.
  let position = prefix.length
  for (let i = 1; i < segments.length - 1; i++) {
    const segment = segments[i]!
    if (segment === '') continue
    const match = value.indexOf(segment, position)
    if (match === -1 || match + segment.length > end) return false
    position = match + segment.length
  }
  return true
}

/**
 * Parse a permission rule string into a structured rule object.
 */
export function parsePermissionRule(
  permissionRule: string,
): ShellPermissionRule {
  // Check for legacy :* prefix syntax first (backwards compatibility)
  const prefix = permissionRuleExtractPrefix(permissionRule)
  if (prefix !== null) {
    return {
      type: 'prefix',
      prefix,
    }
  }

  // Check for new wildcard syntax (contains * but not :* at end)
  if (hasWildcards(permissionRule)) {
    return {
      type: 'wildcard',
      pattern: permissionRule,
    }
  }

  // Otherwise, it's an exact match
  return {
    type: 'exact',
    command: permissionRule,
  }
}

/**
 * Generate permission update suggestion for an exact command match.
 */
export function suggestionForExactCommand(
  toolName: string,
  command: string,
): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: [
        {
          toolName,
          ruleContent: command,
        },
      ],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ]
}

/**
 * Generate permission update suggestion for a prefix match.
 */
export function suggestionForPrefix(
  toolName: string,
  prefix: string,
): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: [
        {
          toolName,
          ruleContent: `${prefix}:*`,
        },
      ],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ]
}
