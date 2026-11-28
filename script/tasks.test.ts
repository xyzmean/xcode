import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskGetTool } from '../src/tools/TaskGetTool/TaskGetTool.js'
import { blockTask, claimTask, createTask, deleteTask, getTask, updateTask } from '../src/utils/tasks.js'

const task = {
  subject: 'Fixture', description: 'Task fixture', status: 'pending' as const,
  blocks: [], blockedBy: [],
}

test('concurrent task mutations preserve IDs and do not revive deleted tasks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-tasks-'))
  const previousDir = process.env.CLAUDE_CONFIG_DIR
  const previousList = process.env.CLAUDE_CODE_TASK_LIST_ID
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.CLAUDE_CODE_TASK_LIST_ID = 'fixture'
  const list = 'fixture'
  try {
    const [first, second, target] = await Promise.all(Array.from({ length: 3 }, () => createTask(list, task)))
    expect(new Set([first, second, target]).size).toBe(3)
    await Promise.all([blockTask(list, first!, target!), blockTask(list, second!, target!)])
    expect((await getTask(list, target!))?.blockedBy.toSorted()).toEqual([first, second].toSorted())
    await updateTask(list, first!, { status: 'completed' })
    const read = await TaskGetTool.call({ taskId: target! }, {} as never, undefined as never, {} as never)
    expect(read.data.task?.blockedBy).toEqual([second!])
    const [, deletedSecond, deletedTarget] = await Promise.all([
      updateTask(list, target!, { description: 'Updated concurrently' }),
      deleteTask(list, second!), deleteTask(list, target!),
    ])
    expect([deletedSecond, deletedTarget]).toEqual([true, true])
    expect(await getTask(list, target!)).toBeNull()
    expect((await getTask(list, first!))?.blocks).toEqual([])
    const newId = await createTask(list, task)
    expect(Number(newId)).toBe(4)
    const other = await createTask(list, task)
    const claims = await Promise.all([newId, other].map(id => claimTask(list, id, 'agent', { checkAgentBusy: true })))
    expect(claims.filter(c => c.success)).toHaveLength(1)
    expect(claims.find(c => !c.success)?.reason).toBe('agent_busy')
  } finally {
    if (previousDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousDir
    if (previousList === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
    else process.env.CLAUDE_CODE_TASK_LIST_ID = previousList
    await rm(dir, { recursive: true, force: true })
  }
})
