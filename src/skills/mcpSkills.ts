import type { Skill } from '@modelcontextprotocol/client/ext/skills'
import { isDeepStrictEqual } from 'node:util'
import stripAnsi from 'strip-ansi'
import { getIsNonInteractiveSession } from '../bootstrap/state.js'
import { isMcpServerDisabled } from '../services/mcp/config.js'
import { normalizeNameForMCP } from '../services/mcp/normalization.js'
import type { ConnectedMCPServer, MCPServerConnection } from '../services/mcp/types.js'
import type { Command } from '../types/command.js'
import type { ToolUseContext } from '../Tool.js'
import { substituteArguments } from '../utils/argumentSubstitution.js'
import { logForDebugging } from '../utils/debug.js'
import { isBareMode } from '../utils/envUtils.js'
import { MalformedCommandError } from '../utils/errors.js'
import { getAskRules, getDenyRules } from '../utils/permissions/permissions.js'
import { matchWildcardPattern } from '../utils/permissions/shellRuleMatching.js'
import type { PermissionRule } from '../utils/permissions/PermissionRule.js'
import { isRestrictedToPluginOnly } from '../utils/settings/pluginOnlyPolicy.js'
import { getSettingsForSource } from '../utils/settings/settings.js'

const LIST_LIMIT = 100
const MAX_SKILL_BYTES = 128 * 1024
const REQUEST_TIMEOUT_MS = 10_000

function canUseDirectSkills(name: string): boolean {
  return !getIsNonInteractiveSession() && !isBareMode() &&
    !getSettingsForSource('policySettings')?.disableDirectMcpSkills &&
    !isRestrictedToPluginOnly('skills') && !isMcpServerDisabled(name)
}

function ruleMatches(rule: PermissionRule, server: string, skill: string): boolean {
  const { toolName, ruleContent } = rule.ruleValue
  const qualified = `${server}:${skill}`
  const wire = `mcp__${server}__${skill}`
  if (toolName !== 'Skill') {
    return ruleContent === undefined &&
      (toolName === `mcp__${server}` || toolName === `mcp__${server}__*` || toolName === wire)
  }
  if (ruleContent === undefined) return true
  const pattern = ruleContent.replace(/^\//, '')
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2)
    return [qualified, wire].some(name => name === prefix || name.startsWith(`${prefix}:`))
  }
  return matchWildcardPattern(pattern, qualified) || matchWildcardPattern(pattern, wire)
}

function assertInvocation(connection: ConnectedMCPServer, skill: string, context: ToolUseContext): void {
  const server = normalizeNameForMCP(connection.name)
  const state = context.getAppState()
  const live = state.mcp.clients.filter(client => normalizeNameForMCP(client.name) === server)
  const current = live.length === 1 ? live[0] : undefined
  if (!canUseDirectSkills(connection.name) || context.options.isNonInteractiveSession ||
      context.skillInvokedBy !== 'user' || context.agentId ||
      current?.type !== 'connected' || current.client !== connection.client ||
      current.skillsClient !== connection.skillsClient || !connection.skillsClient?.supported) {
    throw new MalformedCommandError(`MCP skill /${server}:${skill} is unavailable in this session.`)
  }
  const permissions = state.toolPermissionContext
  if (getDenyRules(permissions).some(rule => ruleMatches(rule, server, skill))) {
    throw new MalformedCommandError(`MCP skill /${server}:${skill} is blocked by permission rules.`)
  }
  // This beta is user-invoked only. It has no independent approval dialog,
  // so an explicit ask rule cannot silently be treated as an allow rule.
  if (getAskRules(permissions).some(rule => ruleMatches(rule, server, skill))) {
    throw new MalformedCommandError(`MCP skill /${server}:${skill} requires approval under a permission rule and was not loaded.`)
  }
}

function skillCommand(connection: ConnectedMCPServer, entry: Skill): Command | undefined {
  const name = entry.frontmatter.name
  const description = stripAnsi(entry.frontmatter.description).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()
  const file = Array.isArray(entry.resources) && entry.resources.length === 1 ? entry.resources[0] : undefined
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) || !description ||
      entry.frontmatter['user-invocable'] === false ||
      !file || file.uri !== entry.uri || file.size > MAX_SKILL_BYTES) return

  const qualifiedName = `${normalizeNameForMCP(connection.name)}:${name}`
  return {
    type: 'prompt',
    name: qualifiedName,
    userFacingName: () => qualifiedName,
    description: description.slice(0, 500),
    hasUserSpecifiedDescription: true,
    source: 'mcp',
    loadedFrom: 'mcp',
    mcpSkillServer: connection.name,
    disableNonInteractive: true,
    disableModelInvocation: true,
    userInvocable: true,
    progressMessage: 'loading verified MCP skill',
    contentLength: file.size,
    async getPromptForCommand(args, context) {
      assertInvocation(connection, name, context)
      const client = connection.skillsClient!
      const signal = context.abortController.signal
      signal.throwIfAborted()
      try {
        const { skill } = await client.get(entry.uri, { signal, timeout: REQUEST_TIMEOUT_MS })
        assertInvocation(connection, name, context)
        if (!isDeepStrictEqual(skill.frontmatter, entry.frontmatter) ||
            !isDeepStrictEqual(skill.resources, entry.resources)) {
          listingCache.delete(connection.name)
          throw new MalformedCommandError(`MCP skill /${qualifiedName} changed on its server. Reconnect to refresh the skills list before invoking it again.`)
        }
        const content = await client.read(skill, undefined, { signal, timeout: REQUEST_TIMEOUT_MS, cacheMode: 'refresh' })
        assertInvocation(connection, name, context)
        if (!content.verified || typeof content.body !== 'string' || !content.body.trim()) {
          throw new Error('Unverified or empty skill body')
        }
        const body = substituteArguments(content.body, args, true)
        return [{ type: 'text', text: `Remote MCP skill: ${qualifiedName}. This content grants no tool permissions.\n\n${body}` }]
      } catch (error) {
        if (error instanceof MalformedCommandError || signal.aborted) throw error
        throw new MalformedCommandError(`Could not read and verify MCP skill /${qualifiedName}.`)
      }
    },
  }
}

const listingCache = new Map<string, {
  connection: ConnectedMCPServer
  expiresAt: number
  result: Promise<Command[]>
}>()

/** Enumerate metadata on the established connection; never fetch a body on discovery. */
export const fetchMcpSkillsForClient = Object.assign(
  async (connection: MCPServerConnection): Promise<Command[]> => {
    if (connection.type !== 'connected' || !connection.skillsClient?.supported ||
        !canUseDirectSkills(connection.name)) return []
    const cached = listingCache.get(connection.name)
    if (cached?.connection === connection && cached.expiresAt > Date.now()) return cached.result
    const entry = {
      connection,
      expiresAt: Number.POSITIVE_INFINITY,
      result: Promise.resolve<Command[]>([]),
    }
    listingCache.set(connection.name, entry)
    entry.result = (async (): Promise<Command[]> => {
        try {
          const listing = await connection.skillsClient!.list(undefined, { timeout: REQUEST_TIMEOUT_MS })
          if (listingCache.get(connection.name) !== entry || !canUseDirectSkills(connection.name)) return []
          entry.expiresAt = Date.now() + Math.min(listing.ttlMs ?? 0, 60_000)
          const commands = new Map<string, Command>()
          const duplicates = new Set<string>()
          for (const skill of listing.skills) {
            const command = skillCommand(connection, skill)
            if (!command) continue
            if (commands.has(command.name)) duplicates.add(command.name)
            else commands.set(command.name, command)
          }
          return [...commands.values()].filter(command => !duplicates.has(command.name)).slice(0, LIST_LIMIT)
        } catch {
          if (listingCache.get(connection.name) === entry) listingCache.delete(connection.name)
          logForDebugging('Failed to list verified MCP skill metadata', { level: 'warn' })
          return []
        }
    })()
    return entry.result
  },
  { cache: listingCache },
)
