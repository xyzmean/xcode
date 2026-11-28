import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NotebookEditTool } from '../src/tools/NotebookEditTool/NotebookEditTool.js'
import { createAssistantMessage } from '../src/utils/messages.js'

test('NotebookEdit maintains the cell schema when converting types', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-notebook-'))
  const path = join(dir, 'example.ipynb')
  try {
    await writeFile(path, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { id: 'cell', cell_type: 'markdown', source: 'markdown', metadata: {} },
        { id: 'attached', cell_type: 'markdown', source: '![image](attachment:a)', metadata: {}, attachments: { a: { 'image/png': 'Zml4dHVyZQ==' } } },
      ],
    }))
    const context = { readFileState: new Map(), updateFileHistoryState() {} } as never
    const edit = (cell_id: string, cell_type: 'code' | 'markdown') => NotebookEditTool.call({
      notebook_path: path, cell_id, cell_type, new_source: 'replacement', edit_mode: 'replace',
    }, context, undefined as never, createAssistantMessage({ content: [] }))
    const notebook = async () => JSON.parse(await readFile(path, 'utf8'))
    expect((await edit('cell', 'code')).data.error).toBe('')
    expect((await notebook()).cells[0]).toMatchObject({ cell_type: 'code', execution_count: null, outputs: [] })
    expect((await edit('cell', 'markdown')).data.error).toBe('')
    const stored = await notebook()
    expect(stored.cells[0]).toEqual({ id: 'cell', cell_type: 'markdown', source: 'replacement', metadata: {} })
    expect((await edit('attached', 'code')).data.error).toMatch(/attachments/)
    expect(await notebook()).toEqual(stored)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
