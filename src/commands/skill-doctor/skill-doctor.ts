import { getProjectRoot } from '../../bootstrap/state.js'
import { getMcpSkillCommands, getSkillToolCommands } from '../../commands.js'
import { estimateSkillFrontmatterTokens } from '../../skills/loadSkillsDir.js'
import { getCommandName, type LocalCommandCall } from '../../types/command.js'
import { getGlobalConfig } from '../../utils/config.js'

const MAX_ROWS = 15

export const call: LocalCommandCall = async (_args, context) => {
  const skills = await getSkillToolCommands(getProjectRoot())
  const mcpSkills = getMcpSkillCommands(context.getAppState().mcp.commands)
  const seen = new Set<string>()
  const usage = getGlobalConfig().skillUsage
  const rows = [...skills, ...mcpSkills].flatMap(command => {
    const name = getCommandName(command)
    if (seen.has(name)) return []
    seen.add(name)
    return [{
      name,
      tokens: estimateSkillFrontmatterTokens(command),
      used: (usage?.[name]?.usageCount ?? 0) > 0,
    }]
  })
  if (rows.length === 0) {
    return { type: 'text', value: 'No model-visible skills loaded.' }
  }
  const unused = rows.filter(row => !row.used)
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
  const total = unused.reduce((sum, row) => sum + row.tokens, 0)
  const lines = [
    `${unused.length} of ${rows.length} model-visible skills have no recorded local usage.`,
    `Their descriptions account for about ${total} tokens before listing limits. Skill bodies are not included.`,
    ...unused.slice(0, MAX_ROWS).map(({ name, tokens }) => `- /${name}: ~${tokens} tokens`),
  ]
  if (unused.length > MAX_ROWS) lines.push(`…and ${unused.length - MAX_ROWS} more.`)
  return { type: 'text', value: lines.join('\n') }
}
