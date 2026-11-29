import type { NormalizedMessage } from '../types/message.js'

/** Filter the REPL display only; keep the conversation and tool context intact. */
export function isFocusViewMessage(message: NormalizedMessage): boolean {
  switch (message.type) {
    case 'assistant':
      return message.isApiErrorMessage || message.message.content.some(block => block.type === 'text')
    case 'user':
      return message.isCompactSummary || (!message.isMeta &&
        message.message.content.some(block => block.type === 'text' || block.type === 'image' || block.type === 'document'))
    case 'system':
      return message.level === 'error' || message.level === 'warning' ||
        message.subtype === 'local_command' || message.subtype === 'compact_boundary' ||
        message.subtype === 'away_summary' || message.subtype === 'api_error'
    default:
      return false
  }
}
