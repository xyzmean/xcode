import type { LocalCommandCall } from '../../types/command.js'
import { saveGlobalConfig } from '../../utils/config.js'
import { isFullscreenActive } from '../../utils/fullscreen.js'

export const call: LocalCommandCall = async (args, context) => {
  if (context.options.isNonInteractiveSession) {
    return { type: 'text', value: "/focus isn't available here yet" }
  }
  if (!isFullscreenActive()) {
    return { type: 'text', value: 'Focus view needs the fullscreen renderer. Set CLAUDE_CODE_NO_FLICKER=1 and restart.' }
  }
  const option = args.trim().toLowerCase()
  if (option && option !== 'on' && option !== 'off') {
    return { type: 'text', value: `Unknown argument "${option}". Use: /focus [on|off]` }
  }
  const enabled = option === 'on' || (!option && !context.getAppState().focusView)
  context.setAppState(state => ({ ...state, focusView: enabled }))
  saveGlobalConfig(config => ({ ...config, briefTranscript: enabled }))
  return { type: 'text', value: enabled ? 'Focus view enabled' : 'Focus view disabled' }
}
