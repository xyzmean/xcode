import { getProjectRoot } from '../../bootstrap/state.js'
import { getCommands, getMcpSkillCommands } from '../../commands.js'
import type { Command, LocalCommandCall } from '../../types/command.js'
import { isBareMode, isSafeMode } from '../../utils/envUtils.js'
import { skillChangeDetector } from '../../utils/skills/skillChangeDetector.js'

function skillNames(commands: readonly Command[]): Set<string> {
  return new Set(commands.flatMap(cmd =>
    cmd.type === 'prompt' && cmd.source !== 'builtin' ? [cmd.name] : [],
  ))
}

export const call: LocalCommandCall = async (_args, context) => {
  const root = getProjectRoot()
  const mcpSkills = getMcpSkillCommands(context.getAppState().mcp.commands)
  const before = skillNames([...await getCommands(root), ...mcpSkills])
  const commands = await skillChangeDetector.reload(root)
  if (commands === null) {
    return { type: 'text', value: 'Reloading skills was blocked by a ConfigChange hook.' }
  }
  const after = skillNames([...commands, ...mcpSkills])
  const added = [...after].filter(name => !before.has(name)).length
  const removed = [...before].filter(name => !after.has(name)).length
  const delta = [added && `${added} added`, removed && `${removed} removed`].filter(Boolean).join(', ')
  const mode = isSafeMode() || isBareMode() ? '; custom skills are disabled in safe mode' : ''
  return {
    type: 'text',
    value: `Reloaded skills: ${after.size} ${after.size === 1 ? 'skill' : 'skills'} available (${delta || 'none added or removed'}${mode}).`,
  }
}
