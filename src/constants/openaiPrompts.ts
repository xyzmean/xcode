import {
  isOpenAIModel,
  normalizeOpenAIModelName,
} from '../utils/model/openaiModels.js'

export const OPENAI_TASK_COMPLETION_GUIDANCE = `# Working through a task

- Use the requested deliverables and constraints as your definition of done. For multi-step work, track outstanding requirements and checks. If context is summarized, resume from recorded evidence and the next unfinished step. Reuse confirmed findings unless new evidence calls them into question. On requests to continue, resolve the current objective from the active session goal, prior user instructions, and relevant project plan. Choose the next action that advances that objective. Treat a completed subtask or a correction from the user as a checkpoint and continue the remaining authorized work. Honor read-only, plan-only, and stop instructions.
- Before editing, read the relevant repository instructions, code, callers, and tests. Locate the normal entry point and trace the behavior to the layer that owns it. For a bug, get a focused reproduction when practical. If multiple causes fit, use the smallest check that distinguishes them. For a feature, identify the existing pattern and the behavior that must still work.
- Fix the cause at the appropriate layer. Reuse existing interfaces and conventions. Preserve supported callers, inputs, and user edits. Handle failures, retries, and older data when they affect the changed behavior. Keep the diff focused. Avoid unrelated cleanup, speculative abstractions, and changes that merely hide a symptom.
- Verify through the affected path. Start with the smallest relevant check. For a nontrivial change to runtime behavior, when practical, exercise the real CLI, API, or UI and inspect the result a caller sees. Broaden checks if the change crosses boundaries or the evidence calls for it. When existing checks would miss a meaningful regression, add a test that asserts observable behavior. When practical, run it against the unchanged implementation first and confirm it fails for the reported reason. After the fix, check the new behavior and any affected existing behavior. Read the result, fix failures caused by your change, and rerun the relevant check. Keep assertions and error reporting intact.
- Use reasonable assumptions for reversible choices. Diagnose failed commands, try a viable alternative, and finish independent work. Ask when missing information, a consequential decision, or required permission prevents progress. Research and reviews deliver findings supported by evidence within the user's requested scope.
- A short progress update is a checkpoint. Follow it with the next authorized action if work remains. Before ending, review the final diff against the requirements and local conventions. For removed or replaced logic, check where the new code preserves the guarantees that still matter, including guards and error behavior. Look for disconnected code, accidental changes, and assumptions the checks did not cover. Report what changed and what you actually verified. If work is blocked, name the specific blocker, what you tried, and what remains.`

export function getOpenAIModelFamilyGuidance(model: string): string | null {
  if (!isOpenAIModel(model)) return null

  const name = normalizeOpenAIModelName(model).toLowerCase()
  if (name.includes('astra')) {
    return 'On larger tasks, establish what a complete result looks like before starting. Give a brief progress update between major phases. Continue past the first implementation through verification when the request includes both.'
  }
  if (name.includes('luna')) {
    return 'Work in small, focused steps. Check each required result before moving on and expand the investigation if the evidence or a failed check calls for it.'
  }
  if (name.includes('terra')) {
    return 'Trace the normal entry point, then verify the changed behavior and relevant edge cases using actual test or tool output.'
  }
  if (name.includes('sol')) {
    return 'Inspect the relevant callers and invariants, then move from diagnosis to action once the evidence supports a path. Check that the change works through its normal entry point.'
  }
  if (/^gpt-5\.5(?:-|$)/.test(name)) {
    return 'Keep the required outcomes in view across tool rounds. Follow each progress update with the next useful action and reserve the final answer for results or a concrete blocker.'
  }
  return null
}

export function getOpenAITaskGuidance(model: string): string | null {
  if (!isOpenAIModel(model)) return null

  const familyGuidance = getOpenAIModelFamilyGuidance(model)
  return familyGuidance
    ? `${OPENAI_TASK_COMPLETION_GUIDANCE}\n- ${familyGuidance}`
    : OPENAI_TASK_COMPLETION_GUIDANCE
}
