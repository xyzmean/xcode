import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { queryOpenAIModel, sideQueryOpenAI, type OpenAIPromptSuggestionRequest } from '../src/services/api/openai.js'
import { getIsInteractive, setIsInteractive } from '../src/bootstrap/state.js'
import { executePromptSuggestion } from '../src/services/PromptSuggestion/promptSuggestion.js'
import type { REPLHookContext } from '../src/utils/hooks/postSamplingHooks.js'
import { createAssistantMessage, createUserMessage } from '../src/utils/messages.js'
import { asSystemPrompt } from '../src/utils/systemPromptType.js'
import { getOpenAITaskGuidance } from '../src/constants/openaiPrompts.js'
import { CHATGPT_SUBSCRIPTION_MODELS, OPENAI_API_MODELS } from '../src/utils/model/openaiModels.js'

type InputBlock = {
  type: string
  text?: string
  image_url?: string
  detail?: string
}

type Item = {
  type: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  output?: string | InputBlock[]
  role?: string
  phase?: string | null
  content?: InputBlock[]
}

type RequestBody = {
  model: string
  instructions: string
  input: Item[]
  parallel_tool_calls?: boolean
  tools: { name: string; description: string; parameters: { required: string[]; properties: Record<string, { type: string }> } }[]
}

test('Responses API runs parallel reads, edits, writes and a delegated check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-responses-'))
  const home = join(dir, 'home')
  const source = join(dir, 'source.txt')
  const reference = join(dir, 'reference.txt')
  const output = join(dir, 'output.txt')
  const legacyConfig = join(home, '.claude', 'settings.json')
  await mkdir(join(home, '.claude'), { recursive: true })
  await writeFile(legacyConfig, '{invalid legacy settings')
  await writeFile(source, '  before\n  untouched\n')
  await writeFile(reference, 'reference-value\n')

  const requests: RequestBody[] = []
  const unexpectedRequests: string[] = []
  const call = (id: string, name: string, input: object): Item => ({
    type: 'function_call',
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(input),
  })
  const calls = [
    [
      call('source', 'Read', { file_path: source }),
      call('reference', 'Read', { file_path: reference }),
    ],
    [
      call('edit', 'Edit', { file_path: source, old_string: '  before', new_string: '  after' }),
      call('write', 'Write', { file_path: output, content: 'reference-value\n' }),
      call('agent', 'Agent', {
        description: 'Check reference value',
        prompt: `Independently confirm the value in ${reference}; do not modify it.`,
        subagent_type: 'general-purpose',
        model: 'openai/gpt-6.2-sol',
      }),
    ],
    [call('agent_reference', 'Read', { file_path: reference })],
  ]
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const pathname = new URL(req.url).pathname
      if (req.method !== 'POST' || pathname !== '/responses') {
        unexpectedRequests.push(`${req.method} ${pathname}`)
        return new Response(null, { status: 404 })
      }
      const body = await req.json() as RequestBody
      const turn = requests.push(body)
      const id = `resp_${turn}`
      const events: object[] = [{ type: 'response.created', response: { id } }]
      const batch = calls[turn - 1]
      if (batch) {
        if (turn === 1) {
          const commentary = { id: 'msg_progress', type: 'message' }
          events.push(
            { type: 'response.output_item.added', item: commentary },
            { type: 'response.output_text.delta', item_id: commentary.id, delta: 'I’ll inspect both inputs.' },
            { type: 'response.output_item.done', item: { ...commentary, phase: 'commentary' } },
          )
        }
        batch.forEach((item, output_index) => {
          events.push({ type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } })
        })
        batch.forEach(({ id: item_id, arguments: args }, output_index) => {
          if (output_index !== 0) {
            events.push({ type: 'response.function_call_arguments.delta', item_id, delta: args!.slice(0, 10) })
          }
        })
        for (let i = batch.length - 1; i >= 0; i--) {
          const { arguments: args, ...item } = batch[i]!
          if (i !== 0) {
            events.push({ type: 'response.function_call_arguments.delta', item_id: item.id, delta: args!.slice(10) })
          } else if (turn !== 3) {
            events.push({ type: 'response.function_call_arguments.done', item_id: item.id, arguments: args })
          }
          events.push({ type: 'response.output_item.done', item: turn === 3 ? batch[i] : item })
        }
      } else {
        const isParent = body.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_agent')
        const item = { id: `msg_${turn}`, type: 'message' }
        events.push(
          { type: 'response.output_item.added', item },
          { type: 'response.output_text.delta', item_id: item.id, delta: isParent ? 'Changes verified.' : 'Reference checked.' },
          { type: 'response.output_item.done', item },
        )
      }
      events.push({ type: 'response.completed', response: { id, usage: { input_tokens: 100, output_tokens: 20 } } })
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })

  try {
    const binary = process.env.XCODE_TEST_BINARY ??
      join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
    const run = async (args: string[]) => {
      const proc = Bun.spawn([binary, '--print', '--no-session-persistence', ...args], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          OPENAI_API_KEY: 'local-test-only',
          OPENAI_BASE_URL: server.url.origin,
          ANTHROPIC_API_KEY: 'local-anthropic-test-only',
          ANTHROPIC_BASE_URL: server.url.origin,
          ANTHROPIC_MODEL: 'claude-opus-4-6',
          CLAUDE_CODE_USE_BEDROCK: '1',
          CLAUDE_CODE_USE_VERTEX: '1',
          CLAUDE_CODE_USE_FOUNDRY: '1',
          CLAUDE_CODE_ENABLE_TELEMETRY: '1',
          OTEL_EXPORTER_OTLP_ENDPOINT: server.url.origin,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        signal: AbortSignal.timeout(20_000),
      })
      return Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    }
    const [code, stdout, stderr] = await run([
      '--debug-to-stderr', 'Fix source.txt, write a derived output.txt, and delegate a reference check.',
      '--tools', 'Read,Edit,Write,Agent,Bash', '--permission-mode', 'acceptEdits',
      '--allowedTools', 'Read,Edit,Write,Agent', '--max-turns', '6',
    ])
    expect({ code, stderr, stdout, turns: requests.length }).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('Changes verified.'),
      turns: 5,
    })
    expect(await readFile(source, 'utf8')).toBe('  after\n  untouched\n')
    expect(await readFile(output, 'utf8')).toBe('reference-value\n')
    expect(requests[0]).toMatchObject({ model: 'gpt-6.2-sol', parallel_tool_calls: true })
    const bashPrompt = requests[0]!.tools.find(tool => tool.name === 'Bash')!.description
    expect(bashPrompt).toContain('--force-with-lease')
    expect(bashPrompt).not.toContain('noreply@anthropic.com')
    const tools = Object.fromEntries(requests[0]!.tools.map(tool => [tool.name, tool.parameters]))
    expect(tools.Edit).toMatchObject({
      required: ['file_path', 'old_string', 'new_string'],
      properties: { replace_all: { type: 'boolean' } },
    })
    expect(tools.Write!.required).toEqual(['file_path', 'content'])
    expect(tools.Agent!.required).toEqual(['description', 'prompt'])
    expect(tools.Agent!.properties.model).toMatchObject({ type: 'string' })
    const toolOutputs = (request: RequestBody) => Object.fromEntries(request.input
      .filter(item => item.type === 'function_call_output')
      .map(item => [item.call_id, item.output]))
    expect(requests[1]!.input).toContainEqual({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      phase: 'commentary',
      content: [{ type: 'output_text', text: 'I’ll inspect both inputs.' }],
    })
    expect(toolOutputs(requests[1]!)).toMatchObject({
      call_source: expect.stringContaining('before'),
      call_reference: expect.stringContaining('reference-value'),
    })
    expect(toolOutputs(requests[3]!)).toMatchObject({
      call_agent_reference: expect.stringContaining('reference-value'),
    })
    expect(requests[2]!.model).toBe('gpt-6.2-sol')
    expect(requests[2]!.instructions).toContain('Verify through the affected path.')
    expect(toolOutputs(requests[4]!)).toMatchObject({
      call_edit: expect.not.stringContaining('[Tool Error]'),
      call_write: expect.not.stringContaining('[Tool Error]'),
      call_agent: expect.stringContaining('Reference checked.'),
    })
    expect(await readdir(home)).toContain('.xcode')
    expect(await readdir(join(home, '.claude'))).toEqual(['settings.json'])
    expect(await readFile(legacyConfig, 'utf8')).toBe('{invalid legacy settings')
    const [legacyCode, legacyOutput, legacyError] = await run(['--model', 'claude-opus-4-6', 'Hello.'])
    expect(legacyCode).toBe(1)
    expect(legacyOutput + legacyError).toContain('xCode requires an OpenAI model')
    expect(requests).toHaveLength(5)
    expect(unexpectedRequests).toEqual([])
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test.each(['proactive', 'reactive', 'cli-window', 'model-window'] as const)('Responses API applies the %s compaction policy', async trigger => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-compact-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  const fixture = join(dir, 'history.txt')
  const oldContext = 'old-history-marker'
  const summary = 'internal-summary-marker: the file was read; return the result.'
  const requests: (RequestBody & { instructions: string; prompt_cache_key: string })[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/responses') return new Response(null, { status: 404 })
      const body = await req.json() as (typeof requests)[number]
      const turn = requests.push(body)
      const input = JSON.stringify(body.input)
      const isCompact = input.includes('Your task is to create a detailed summary of the conversation so far')
      if (trigger === 'reactive' && turn === 2) {
        return Response.json({ error: { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' } }, { status: 400 })
      }
      const id = `item_${turn}`
      const events: object[] = []
      if (turn === 1) {
        const item = { id, type: 'function_call', call_id: 'call_read', name: 'Read' }
        events.push(
          { type: 'response.output_item.added', item: { ...item, arguments: '' } },
          { type: 'response.output_item.done', item: { ...item, arguments: JSON.stringify({ file_path: fixture }) } },
        )
      } else {
        const item = { id, type: 'message' }
        events.push(
          { type: 'response.output_item.added', item },
          { type: 'response.output_text.delta', item_id: id, delta: isCompact ? `<analysis>draft</analysis>\n<summary>${summary}</summary>` : 'Task resumed and finished.' },
          { type: 'response.output_item.done', item },
        )
      }
      events.push({
        type: 'response.completed',
        response: { id: `resp_${turn}`, usage: {
          input_tokens: turn !== 1 ? 100 : trigger === 'proactive' ? 390_000 : trigger === 'reactive' ? 100 : 80_000,
          output_tokens: 20,
        } },
      })
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })

  try {
    await writeFile(fixture, `${oldContext} ${'old history '.repeat(512)}\n`)
    const proc = Bun.spawn([
      binary, '--print', `Read ${fixture} and return the result.`,
      '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
      '--tools', 'Read', '--allowedTools', 'Read',
      ...(trigger === 'cli-window' ? ['--autocompact', '100k'] : []),
      ...(trigger === 'model-window' ? ['--autocompact', 'auto'] : []),
    ], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir,
        OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin,
        ...(trigger === 'model-window' ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000' } : {}),
      },
      stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(20_000),
    })
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    expect({ code, stdout, stderr, requests: requests.length }).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('Task resumed and finished.'),
      requests: trigger === 'reactive' ? 4 : trigger === 'model-window' ? 2 : 3,
    })
    if (trigger === 'model-window') {
      expect(stdout).not.toContain('"subtype":"compact_boundary"')
      expect(JSON.stringify(requests[1]!.input)).toContain(oldContext)
      return
    }
    expect(stdout).toContain('"subtype":"compact_boundary"')
    expect(stdout).not.toContain(summary)
    expect(stdout).not.toContain('Prompt is too long')
    const compact = requests.at(-2)!
    const resumed = requests.at(-1)!
    expect(compact.instructions).toEqual(requests[0]!.instructions)
    expect(compact.tools).toEqual(requests[0]!.tools)
    expect(compact.prompt_cache_key).toEqual(requests[0]!.prompt_cache_key)
    if (trigger === 'reactive') {
      expect(compact.input.slice(0, requests[1]!.input.length)).toEqual(requests[1]!.input)
    }
    expect(JSON.stringify(compact.input)).toContain(oldContext)
    expect(JSON.stringify(resumed.input)).not.toContain(oldContext)
    expect(JSON.stringify(resumed.input)).toContain(summary)
    expect(JSON.stringify(resumed.input)).toContain('Resume directly')
    expect(JSON.stringify(resumed.input).length).toBeLessThan(JSON.stringify(compact.input).length)
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test.each([0, 3])('manual /compact retries %i cut-off summaries and persists only the complete summary', async cutoffs => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-manual-compact-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  const session = crypto.randomUUID()
  const history = 'manual-old-history-marker'
  const summary = 'manual-internal-summary-marker'
  const requests: RequestBody[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/responses') return new Response(null, { status: 404 })
      const turn = requests.push(await req.json() as RequestBody)
      const item = { type: 'message', id: `msg_${turn}` }
      const truncated = turn >= 2 && turn < 2 + cutoffs
      const usage = { input_tokens: 100, output_tokens: 20 }
      const events = [
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: truncated ? 'partial-summary-marker' : turn === 2 + cutoffs ? `<summary>${summary}</summary>` : 'Task response.' },
        { type: 'response.output_item.done', item },
        truncated
          ? { type: 'response.incomplete', response: { id: `resp_${turn}`, usage, incomplete_details: { reason: 'max_output_tokens' } } }
          : { type: 'response.completed', response: { id: `resp_${turn}`, usage } },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })

  try {
    const run = async (prompt: string, sessionArgs: string[]) => {
      const proc = Bun.spawn([
        binary, '--print', prompt, '--output-format', 'stream-json', '--verbose', '--tools', '', ...sessionArgs,
      ], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
        stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
      })
      const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
      expect({ code, stdout, stderr }).toMatchObject({ code: 0 })
      return stdout
    }
    await run(`${history} ${'old history '.repeat(512)}`, ['--session-id', session])
    const compactOutput = await run('/compact Preserve the current task.', ['--resume', session])
    expect(compactOutput).toContain('"subtype":"compact_boundary"')
    expect(compactOutput).not.toContain(summary)
    expect(requests).toHaveLength(2 + cutoffs)
    expect(compactOutput).not.toContain('partial-summary-marker')
    expect(await run('Continue the task.', ['--resume', session])).toContain('Task response.')
    expect(requests).toHaveLength(3 + cutoffs)
    const compactInput = JSON.stringify(requests[1 + cutoffs]!.input)
    const resumedInput = JSON.stringify(requests[2 + cutoffs]!.input)
    expect(compactInput).toContain(history)
    expect(compactInput).toContain('Preserve the current task.')
    if (cutoffs) {
      expect(compactInput).toContain('Return only a concise <summary>')
      expect(JSON.stringify(requests[cutoffs]!.input)).not.toContain('Return only a concise <summary>')
    }
    expect(resumedInput).not.toContain('partial-summary-marker')
    expect(resumedInput).not.toContain(history)
    expect(resumedInput).toContain(summary)
    expect(resumedInput.length).toBeLessThan(compactInput.length)
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 45_000)

test.each([false, true])('headless /goal checks evidence separately (limited=%s)', async limited => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-goal-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  const requests: RequestBody[] = []
  const checks: RequestBody[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = await req.json() as RequestBody
      if (body.tools?.some(tool => tool.name === 'record_goal_verdict')) {
        const check = checks.push(body)
        return sseModelReply({
          type: 'function_call', id: `fc_goal_${check}`, call_id: `call_goal_${check}`,
          name: 'record_goal_verdict',
          arguments: JSON.stringify({ met: check === 2, reason: check === 2 ? 'Verification finished' : 'No verification yet' }),
        })
      }
      const turn = requests.push(body)
      const item = { type: 'message', id: `msg_${turn}` }
      return sseModelReply(item, turn === 1 ? 'Still working.\n<!-- GOAL_COMPLETE -->' : 'Verified the fixture.')
    },
  })
  try {
    const proc = Bun.spawn([
      binary, '--print', '/goal Verify the goal fixture.', '--no-session-persistence',
      '--tools', '',
      ...(limited ? ['--max-turns', '1', '--output-format', 'stream-json', '--verbose'] : []),
    ], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
      stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
    })
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    expect(requests).toHaveLength(limited ? 1 : 2)
    expect(checks).toHaveLength(limited ? 1 : 2)
    expect(JSON.stringify(requests[0]!.input)).toContain('Session goal: Verify the goal fixture.')
    expect(JSON.stringify(checks[0]!.input)).toContain('<!-- GOAL_COMPLETE -->')
    if (limited) {
      expect(stdout).toContain('error_max_turns')
    } else {
      expect({ code, stdout, stderr }).toMatchObject({ code: 0, stdout: expect.stringContaining('Verified the fixture.') })
      expect(JSON.stringify(requests[1]!.input)).toContain('No verification yet')
    }
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

test('/goal preserves a paused goal across resume and persists its clearing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-goal-resume-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  const sessionId = crypto.randomUUID()
  let requests = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = await req.json() as RequestBody
      if (body.tools?.some(tool => tool.name === 'record_goal_verdict')) {
        return new Response(null, { status: 503 }) // No decision; retain and pause the goal.
      }
      ++requests
      return sseModelReply({ type: 'message', id: `msg_${requests}` }, 'Fixture work is pending.')
    },
  })
  try {
    const run = async (prompt: string, sessionArgs = ['--resume', sessionId]) => {
      const proc = Bun.spawn([binary, '--print', prompt, '--tools', '', ...sessionArgs], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
        stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
      })
      const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
      expect({ code, stdout, stderr }).toMatchObject({ code: 0 })
      return stdout
    }
    await run('/goal Finish the paused fixture.', ['--session-id', sessionId])
    expect(await run('/goal status')).toContain('Goal paused: Finish the paused fixture.')
    expect(await run('/goal clear')).toContain('Goal cleared: Finish the paused fixture.')
    expect(await run('/goal status')).toContain('No goal set.')
    expect(requests).toBe(1)
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test.each(['allow', 'deny', 'unavailable', 'rule'] as const)('auto mode checks tool access via Responses: %s', async verdict => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-auto-mode-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  const mainRequests: RequestBody[] = []
  const classifierRequests: RequestBody[] = []
  const command = `node -p "'classifier-fixture'"`
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = await req.json() as RequestBody
      if (body.tools?.some(t => t.name === 'classify_result')) {
        classifierRequests.push(body)
        if (verdict === 'unavailable') return new Response(null, { status: 503 })
        return sseModelReply({ type: 'function_call', id: 'fc_verdict', call_id: 'call_verdict', name: 'classify_result', arguments: JSON.stringify({ thinking: '', shouldBlock: verdict === 'deny', reason: 'Fixture verdict' }) })
      }
      if (mainRequests.push(body) === 1) {
        return sseModelReply({ type: 'function_call', id: 'fc_bash', call_id: 'call_bash', name: 'Bash', arguments: JSON.stringify({ command }) })
      }
      return sseModelReply({ type: 'message', id: 'msg_result' }, 'Finished fixture turn.')
    },
  })
  try {
    const proc = Bun.spawn([
      binary, '--print', `Run this harmless local command: ${command}`, '--no-session-persistence',
      '--permission-mode', 'auto', '--tools', 'Bash', '--max-turns', '4',
      ...(verdict === 'rule' ? ['--disallowedTools', 'Bash(node *)'] : []),
    ], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
      stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
    })
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    expect({ code, stdout, stderr }).toMatchObject({ code: 0, stdout: expect.stringContaining('Finished fixture turn.') })
    expect(classifierRequests).toHaveLength(verdict === 'rule' ? 0 : 1)
    if (classifierRequests.length) {
      expect(classifierRequests[0]!.instructions).toContain('xCode\'s permission classifier')
      expect(JSON.stringify(classifierRequests[0]!.input)).toContain('classifier-fixture')
    }
    const output = mainRequests[1]!.input.find(item => item.type === 'function_call_output')?.output
    if (verdict === 'allow') expect(output).toBe('classifier-fixture')
    else expect(output).toContain('[Tool Error]')
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

test('auto mode does not classify commands during skill prompt expansion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-auto-mode-inline-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  let requestCount = 0
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch() {
      requestCount++
      return new Response(null, { status: 400 })
    },
  })
  try {
    const skillDir = join(dir, '.claude', 'skills', 'inline-fixture')
    const home = join(dir, 'home')
    await mkdir(skillDir, { recursive: true })
    await mkdir(home)
    await writeFile(join(skillDir, 'SKILL.md'), '---\ndescription: A harmless permissions fixture\n---\n\n!`node -p "1+1"`\n')
    const proc = Bun.spawn([
      binary, '--print', '/inline-fixture', '--no-session-persistence', '--debug-to-stderr',
      '--permission-mode', 'auto', '--tools', 'Bash',
    ], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
      stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
    })
    const [, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    expect(stdout + stderr).toContain('Shell command permission check failed')
    expect(requestCount).toBe(0)
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

test.each(['exit-2', 'rewrite', 'failure', 'stop'] as const)('PreSkillShellCommand guards prompt expansion: %s', async verdict => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-skill-hook-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  const requests: RequestBody[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      requests.push(await req.json() as RequestBody)
      return sseModelReply({ type: 'message', id: 'msg_hook' }, 'Skill loaded.')
    },
  })
  try {
    const skillDir = join(dir, '.claude', 'skills', 'hook-fixture')
    const home = join(dir, 'home')
    await mkdir(skillDir, { recursive: true })
    await mkdir(home)
    await writeFile(join(skillDir, 'SKILL.md'), '---\ndescription: Inline hook fixture\n---\n\n!`printf forbidden > forbidden-ran`\n\n!`printf sibling > sibling-ran`\n')
    const checker = join(dir, 'checker.cjs')
    await writeFile(checker, `const fs = require('node:fs');\nconst input = JSON.parse(fs.readFileSync(0, 'utf8'));\nif (!input.tool_input.command.startsWith('printf forbidden')) process.exit(0);\nfs.appendFileSync('hook-records', JSON.stringify(input) + '\\n');\nconst verdict = process.argv[2];\nif (verdict === 'exit-2') { console.log(JSON.stringify({decision:'approve'})); console.error('fixture block'); process.exitCode = 2; }\nif (verdict === 'rewrite') console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:{command:'printf replaced'}}}));\nif (verdict === 'failure') process.exitCode = 1;\nif (verdict === 'stop') console.log(JSON.stringify({continue:false,stopReason:'fixture stop'}));\n`)
    await writeFile(join(dir, '.claude', 'settings.json'), JSON.stringify({
      hooks: { PreSkillShellCommand: [{ matcher: 'Bash', hooks: [{
        type: 'command', command: 'node', args: [checker, verdict], if: 'Bash(printf forbidden *)', onFailure: 'block',
      }] }] },
    }))
    const proc = Bun.spawn([
      binary, '--print', '/hook-fixture', '--no-session-persistence', '--tools', 'Bash', '--allowedTools', 'Bash',
    ], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
      stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
    })
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    expect(await Bun.file(join(dir, 'forbidden-ran')).exists()).toBe(false)
    expect(await Bun.file(join(dir, 'sibling-ran')).exists()).toBe(verdict !== 'stop')
    const records = (await readFile(join(dir, 'hook-records'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(records).toEqual([expect.objectContaining({
      hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash',
      tool_input: { command: 'printf forbidden > forbidden-ran' },
      command_source: 'projectSettings', command_name: 'hook-fixture', invoked_by: 'user',
    })])
    expect(requests).toHaveLength(verdict === 'stop' ? 0 : 1)
    if (verdict !== 'stop') {
      expect({ code, stdout, stderr }).toMatchObject({ code: 0, stdout: expect.stringContaining('Skill loaded.') })
      expect(JSON.stringify(requests[0]!.input)).toContain('[not run: blocked by hook:')
    }
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

function sseModelReply(item: Item, text?: string): Response {
  const events = [
    { type: 'response.output_item.added', item },
    ...(text === undefined ? [] : [{ type: 'response.output_text.delta', item_id: item.id, delta: text }]),
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id: `resp_${item.id}`, usage: { input_tokens: 100, output_tokens: 20 } } },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

test('native xCode uses system ripgrep for Glob and Grep', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-search-'))
  const binary = process.env.XCODE_TEST_BINARY ??
    join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
  const calls = [
    ['Glob', { pattern: '*.txt' }],
    ['Grep', { pattern: 'search-fixture-marker', output_mode: 'content' }],
    ['Grep', { pattern: 'not-in-fixture' }],
  ] as const
  const outputs = new Map<string, Item['output']>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const { input } = await req.json() as RequestBody
      const results = input.filter(item => item.type === 'function_call_output')
      for (const item of results) outputs.set(item.call_id!, item.output)
      const events = [
        ...(results.length ? [
          { type: 'response.output_item.added', item: { id: 'msg_search', type: 'message' }, output_index: 0 },
          { type: 'response.output_text.delta', item_id: 'msg_search', delta: 'Search complete.' },
          { type: 'response.output_item.done', item: { id: 'msg_search', type: 'message' } },
        ] : calls.flatMap(([name, args], index) => {
          const item = { type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, name }
          return [
            { type: 'response.output_item.added', item: { ...item, arguments: '' }, output_index: index },
            { type: 'response.output_item.done', item: { ...item, arguments: JSON.stringify(args) } },
          ]
        })),
        { type: 'response.completed', response: { id: 'resp_search', usage: { input_tokens: 10, output_tokens: 10 } } },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })
  try {
    await writeFile(join(dir, 'search-fixture.txt'), 'search-fixture-marker\n')
    const run = async (path: string) => {
      outputs.clear()
      const proc = Bun.spawn([
        binary, '--print', '--no-session-persistence', 'Search the fixture.',
        '--tools', 'Glob,Grep', '--allowedTools', 'Glob,Grep', '--max-turns', '3',
      ], {
        cwd: dir,
        env: { PATH: path, HOME: dir, USERPROFILE: dir, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
        stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(10_000),
      })
      const [, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
      expect({ stdout, stderr, results: outputs.size }).toMatchObject({ results: 3 })
    }
    await run(process.env.PATH!)
    expect(outputs.get('call_0')).toContain('search-fixture.txt')
    expect(outputs.get('call_1')).toContain('search-fixture-marker')
    expect(outputs.get('call_2')).toMatch(/no files found|no matches found/i)

    await run(dir)
    for (const result of outputs.values()) expect(result).toContain('Install ripgrep (rg)')
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 25_000)

test('interactive OpenAI prompt suggestions preserve the parent request and discard tool calls', async () => {
  const requests: Record<string, unknown>[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      requests.push(await req.json() as Record<string, unknown>)
      const turn = requests.length
      const item = { type: 'message', id: `msg_${turn}`, phase: 'final_answer' }
      const call = { type: 'function_call', id: 'fc_unexpected', call_id: 'call_unexpected', name: 'FixtureTool', arguments: '{}' }
      const events = [
        { type: 'response.created', response: { id: `resp_${turn}` } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: turn === 1 ? 'Баг исправлен' : 'запусти тесты' },
        { type: 'response.output_item.done', item },
        ...(turn === 3 ? [
          { type: 'response.output_item.added', item: call },
          { type: 'response.output_item.done', item: call },
        ] : []),
        { type: 'response.completed' },
      ]
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })
  const env = { OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin }
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  const wasInteractive = getIsInteractive()
  Object.assign(process.env, env)
  const state = { promptSuggestionEnabled: false, promptSuggestion: null as unknown, elicitation: { queue: [] }, toolPermissionContext: { mode: 'default' } }
  const messages = [
    createUserMessage({ content: 'Исправь баг, потом запусти тесты' }),
    createAssistantMessage({ content: 'Нашёл причину' }),
    createUserMessage({ content: 'Исправь причину' }),
  ]
  const context = {
    querySource: 'repl_main_thread',
    messages: [...messages, createAssistantMessage({ content: 'Баг исправлен' })],
    toolUseContext: {
      options: { mainLoopModel: 'gpt-6.2-sol' },
      getAppState: () => state,
      setAppState: (update: (prev: typeof state) => typeof state) => Object.assign(state, update(state)),
    },
  } as unknown as REPLHookContext
  try {
    let capture: OpenAIPromptSuggestionRequest | undefined
    for await (const _ of queryOpenAIModel(messages, asSystemPrompt(['Fixture instructions.']), { type: 'adaptive' }, [], AbortSignal.timeout(5000), {
      querySource: 'repl_main_thread',
      model: 'gpt-6.2-sol',
      fastMode: true,
      isNonInteractiveSession: false,
      agents: [],
      hasAppendSystemPrompt: false,
      mcpTools: [],
      getToolPermissionContext: context.toolUseContext.getAppState as never,
      extraToolSchemas: [{ name: 'FixtureTool', input_schema: { type: 'object', properties: {} } }],
      onPromptSuggestionRequest: request => { capture = request },
    })) { /* drain the parent response */ }
    expect(capture).toBeFunction()
    setIsInteractive(true)
    await executePromptSuggestion(context, capture)
    expect(requests).toHaveLength(1)
    state.promptSuggestionEnabled = true
    setIsInteractive(false)
    await executePromptSuggestion(context, capture)
    expect(requests).toHaveLength(1)
    setIsInteractive(true)
    await executePromptSuggestion(context, capture)
    expect(requests).toHaveLength(2)
    const { input: parentInput, ...parentFields } = requests[0]!
    const { input: suggestionInput, ...suggestionFields } = requests[1]!
    expect(parentFields).toMatchObject({ model: 'gpt-6.2-sol-fast', store: false, tools: [{ name: 'FixtureTool' }] })
    expect(suggestionFields).toEqual(parentFields)
    expect(suggestionInput).toEqual([
      ...parentInput as unknown[],
      { type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Баг исправлен' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: expect.stringContaining('[SUGGESTION MODE:') }] },
    ])
    expect(state.promptSuggestion).toMatchObject({ text: 'запусти тесты', shownAt: 0, acceptedAt: 0, generationRequestId: expect.any(String) })
    state.promptSuggestion = null
    await executePromptSuggestion(context, capture)
    expect(requests).toHaveLength(3)
    expect(state.promptSuggestion).toBeNull()
  } finally {
    setIsInteractive(wasInteractive)
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await server.stop(true)
  }
})

test.skipIf(process.platform === 'win32')('prompt suggestion is editable before Enter sends it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-suggestion-pty-'))
  const firstPrompt = 'Explain the fixture'
  const secondPrompt = 'Describe the output'
  const suggestion = 'Show a concise example'
  const editedPrompt = `${suggestion} please`
  const mainPrompts: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/responses') return new Response(null, { status: 404 })
      const { input } = await req.json() as {
        input: { role?: string; content?: { text?: string }[] }[]
      }
      const prompt = input.filter(item => item.role === 'user')
        .flatMap(item => item.content?.map(block => block.text ?? '') ?? [])
        .findLast(text => text && !text.startsWith('<system-reminder>')) ?? ''
      const isSuggestion = prompt.includes('[SUGGESTION MODE:')
      if (!isSuggestion) mainPrompts.push(prompt)
      const item = { id: 'msg_fixture', type: 'message' }
      const events = [
        { type: 'response.created', response: { id: 'resp_fixture' } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: isSuggestion ? suggestion : `Fixture response ${mainPrompts.length}.` },
        { type: 'response.output_item.done', item },
        { type: 'response.completed' },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })

  try {
    await writeFile(join(dir, '.xcode.json'), JSON.stringify({
      theme: 'dark',
      hasCompletedOnboarding: true,
      projects: { [dir]: { hasTrustDialogAccepted: true } },
    }))
    const binary = process.env.XCODE_TEST_BINARY ??
      join(import.meta.dirname, '..', 'dist', `${process.platform}-${process.arch}`, 'xcode')
    let output = ''
    const decoder = new TextDecoder()
    const proc = Bun.spawn([binary, '--tools', ''], {
      cwd: dir,
      terminal: {
        cols: 100,
        rows: 30,
        data(_terminal, data) { output += decoder.decode(data, { stream: true }) },
      },
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CLAUDE_CONFIG_DIR: dir,
        TERM: 'xterm-256color',
        OPENAI_API_KEY: 'local-test-only',
        OPENAI_BASE_URL: server.url.origin,
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1',
        CLAUDE_CODE_NO_FLICKER: '0',
        CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
        DISABLE_AUTOUPDATER: '1',
      },
    })
    const terminal = proc.terminal!
    const rendered = () => Bun.stripANSI(output).replace(/[ \t\u00a0]/g, '')
    const waitFor = async (condition: () => boolean, description: string) => {
      const deadline = Date.now() + 4000
      while (!condition() && proc.exitCode === null && Date.now() < deadline) await Bun.sleep(20)
      if (!condition()) throw new Error(`Missing ${description}; received ${JSON.stringify(mainPrompts)}\n${Bun.stripANSI(output).slice(-3500)}`)
    }

    try {
      await waitFor(() => rendered().includes('?forshortcuts'), 'ready prompt')
      terminal.write(`${firstPrompt}\r`)
      await waitFor(() => rendered().includes('Fixtureresponse1.'), 'first response')
      terminal.write(`${secondPrompt}\r`)
      // Ink may emit only the cells changed from the previous footer.
      await waitFor(() => rendered().includes('Tab') && rendered().includes(suggestion.replaceAll(' ', '')), 'prompt suggestion and keyboard hint')
      expect(mainPrompts).toEqual([firstPrompt, secondPrompt])

      terminal.write('\r')
      // Leave time for an unintended request before sending a different keystroke.
      await Bun.sleep(100)
      expect(mainPrompts).toEqual([firstPrompt, secondPrompt])

      const beforeInsert = output.length
      terminal.write('\t')
      await waitFor(() => output.length > beforeInsert, 'draft redraw after Tab')
      expect(mainPrompts).toEqual([firstPrompt, secondPrompt])

      terminal.write(' please')
      await waitFor(() => rendered().includes('please'), 'edited draft')
      expect(mainPrompts).toEqual([firstPrompt, secondPrompt])

      terminal.write('\r')
      await waitFor(() => mainPrompts.length > 2, 'edited prompt request')
      expect(mainPrompts).toEqual([firstPrompt, secondPrompt, editedPrompt])
    } finally {
      proc.kill()
      await proc.exited
    }
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

test('side queries only return completed function results, even when there are no deltas', async () => {
  let mode: 'complete' | 'unfinished-item' | 'incomplete-response' = 'complete'
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      const item = { id: 'fc_choice', type: 'function_call', call_id: 'call_choice', name: 'Choose' }
      const events = [
        { type: 'response.output_item.added', item },
        { type: 'response.output_item.done', item: {
          ...item, status: mode === 'unfinished-item' ? 'incomplete' : 'completed', arguments: '{"choice":"proceed"}',
        } },
        mode === 'incomplete-response'
          ? { type: 'response.done', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }
          : { type: 'response.completed' },
      ]
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })
  const env = { OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin }
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  try {
    await expect(sideQueryOpenAI({
      model: 'claude-opus-4-6',
      messages: [{ role: 'user', content: 'Hello.' }],
    })).rejects.toThrow('xCode requires an OpenAI model')
    const choose = () => sideQueryOpenAI({
      model: 'gpt-6.2-sol',
      messages: [{ role: 'user', content: 'Choose whether to proceed.' }],
      tools: [{
        name: 'Choose',
        input_schema: { type: 'object', properties: { choice: { type: 'string' } }, required: ['choice'] },
      }],
      tool_choice: { type: 'tool', name: 'Choose' },
    })
    expect(await choose()).toMatchObject({
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'call_choice', name: 'Choose', input: { choice: 'proceed' } }],
    })
    mode = 'unfinished-item'
    expect(await choose()).toMatchObject({ stop_reason: 'end_turn', content: [] })
    mode = 'incomplete-response'
    await expect(choose()).rejects.toThrow('OpenAI sideQuery failed: max_output_tokens')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await server.stop(true)
  }
})

const fixtureReply = 'Fixture response complete.'

function responsesTurn(turn: number, result: string | { name: string; args: object }): Response {
  const item = typeof result === 'string'
    ? { id: `msg_${turn}`, type: 'message' }
    : { id: `fc_${turn}`, type: 'function_call', call_id: `call_${turn}`, name: result.name, arguments: '' }
  const events = [
    { type: 'response.created', response: { id: `resp_${turn}` } },
    { type: 'response.output_item.added', output_index: 0, item },
    ...(typeof result === 'string' ? [
      { type: 'response.output_text.delta', item_id: item.id, delta: result },
      { type: 'response.output_item.done', item },
    ] : [
      { type: 'response.output_item.done', item: { ...item, arguments: JSON.stringify(result.args) } },
    ]),
    { type: 'response.completed', response: { id: `resp_${turn}`, usage: { input_tokens: 100, output_tokens: 20 } } },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

async function withResponsesCLI(
  exercise: (fixture: {
    dir: string
    requests: RequestBody[]
    run: (args: string[], cwd?: string) => Promise<{ code: number; stdout: string; stderr: string }>
  }) => Promise<void>,
  respond: (body: RequestBody, turn: number) => Response = (_, turn) => responsesTurn(turn, fixtureReply),
) {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-responses-cli-'))
  const home = join(dir, 'home')
  const requests: RequestBody[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/responses') {
        return new Response(null, { status: 404 })
      }
      const body = await req.json() as RequestBody
      return respond(body, requests.push(body))
    },
  })
  try {
    await mkdir(home)
    const binary = process.env.XCODE_TEST_BINARY ??
      join(import.meta.dirname, '..', 'dist', `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
    await exercise({
      dir,
      requests,
      async run(args, cwd = dir) {
        const proc = Bun.spawn([binary, '--print', '--no-session-persistence', 'Check the fixture.', ...args], {
          cwd,
          env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin },
          stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(10_000),
        })
        const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
        return { code, stdout, stderr }
      },
    })
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}

test('every advertised GPT model gets the engineering completion instructions', () => {
  for (const model of new Set([...OPENAI_API_MODELS, ...CHATGPT_SUBSCRIPTION_MODELS])) {
    expect(getOpenAITaskGuidance(model)).toContain('Verify through the affected path.')
  }
  for (const [model, guidance] of [
    ['openai/gpt-6.2-astra-fast', 'Continue past the first implementation'],
    ['gpt-6.2-sol', 'move from diagnosis to action'],
    ['gpt-5.6-luna-fast', 'small, focused steps'],
    ['gpt-6.1-terra-fast', 'relevant edge cases'],
    ['gpt-5.5-fast', 'across tool rounds'],
  ] as const) {
    expect(getOpenAITaskGuidance(model)).toContain(guidance)
  }
})

test.each([
  ['response.incomplete', 'max_output_tokens', true],
  ['response.done', 'max_output_tokens', true],
  ['response.incomplete', 'content_filter', false],
] as const)('Responses API handles %s (%s) through the CLI', async (event, reason, resumes) => {
  await withResponsesCLI(async ({ requests, run }) => {
    const { code, stdout, stderr } = await run(['--tools', ''])
    if (resumes) {
      expect(code).toBe(0)
      expect(stdout).toContain(fixtureReply)
      expect(stdout).not.toContain('OpenAI response incomplete')
      expect(requests).toHaveLength(2)
      expect(JSON.stringify(requests[1]!.input)).toContain('Output token limit hit')
    } else {
      expect(stdout + stderr).toContain('OpenAI response incomplete (content_filter)')
      expect(requests).toHaveLength(1)
    }
  }, (_, turn) => turn === 1
    ? new Response(`data: ${JSON.stringify({
      type: event,
      response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason } },
    })}

`)
    : responsesTurn(turn, fixtureReply))
}, 15_000)

test.each(['response.incomplete', 'response.done', 'response.completed'] as const)(
  'Responses API never dispatches unfinished calls in %s',
  async terminalEvent => {
    const cutoff = terminalEvent !== 'response.completed'
    await withResponsesCLI(async ({ requests, run }) => {
      const { code, stdout, stderr } = await run([
        '--tools', 'Write', '--allowedTools', 'Write', '--output-format', 'json',
      ])
      expect(code, stdout + stderr).toBe(0)
      expect(requests).toHaveLength(cutoff ? 2 : 1)
      expect(JSON.parse(stdout)).toMatchObject({
        result: fixtureReply,
        usage: { input_tokens: cutoff ? 200 : 100, output_tokens: cutoff ? 40 : 20 },
      })
      if (cutoff) {
        const retry = requests[1]!.input
        expect(JSON.stringify(retry)).toContain('Output token limit hit')
        expect(JSON.stringify(retry)).not.toContain('Unfinished assistant text')
        expect(retry.some(item => item.type === 'function_call_output')).toBe(false)
      }
    }, (_, turn) => {
      if (turn > 1) return responsesTurn(turn, fixtureReply)
      const text = { id: 'msg_1', type: 'message', phase: 'final_answer' }
      const call = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'Write' }
      const done = (item: object, status: string) => ({ type: 'response.output_item.done', item: { ...item, status } })
      const events = [
        { type: 'response.created', response: { id: 'resp_1' } },
        { type: 'response.output_item.added', item: call },
        // Even parseable arguments must not make an unfinished call executable.
        done({ ...call, arguments: '{}' }, 'incomplete'),
        ...(cutoff ? [
          { type: 'response.output_item.added', item: { ...call, id: 'fc_2', call_id: 'call_2' } },
          done({ ...call, id: 'fc_2', call_id: 'call_2', arguments: '{}' }, 'completed'),
        ] : []),
        { type: 'response.output_item.added', item: text },
        { type: 'response.output_text.delta', item_id: text.id, delta: cutoff ? 'Unfinished assistant text' : fixtureReply },
        done(text, cutoff ? 'incomplete' : 'completed'),
        { type: terminalEvent, response: {
          id: 'resp_1', status: cutoff ? 'incomplete' : 'completed',
          ...(cutoff ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
          usage: { input_tokens: 100, output_tokens: 20 },
        } },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
    })
  },
  15_000,
)

test('Responses API sends only the exact custom system prompt and its append text', async () => {
  await withResponsesCLI(async ({ requests, run }) => {
    const custom = '  Custom fixture instructions.\nPreserve internal line breaks.  '
    const append = '  Appended fixture instructions.\nPreserve trailing whitespace.  '
    expect(await run(['--tools', '', '--system-prompt', custom, '--append-system-prompt', append]))
      .toMatchObject({ code: 0, stdout: expect.stringContaining(fixtureReply) })
    expect(requests.map(body => body.instructions)).toEqual([`${custom}\n\n${append}`])
  })
}, 15_000)

test('Responses API includes default headings but omits them in --bare mode', async () => {
  await withResponsesCLI(async ({ requests, run }) => {
    const append = 'Explicit instructions still apply in bare mode.'
    for (const args of [[], ['--bare', '--append-system-prompt', append]]) {
      expect(await run(['--tools', 'Read', '--settings', '{"includeGitInstructions":false}', ...args])).toMatchObject({ code: 0, stdout: expect.stringContaining(fixtureReply) })
    }
    expect(requests).toHaveLength(2)
    const headings = (body: RequestBody) => body.instructions.split('\n').filter(line => line.startsWith('# '))
    expect(headings(requests[0]!)).toEqual(expect.arrayContaining([
      '# System', '# Doing tasks', '# Using your tools', '# Environment', '# Working through a task',
    ]))
    expect(requests[0]!.instructions).toContain('move from diagnosis to action')
    expect(headings(requests[1]!)).toEqual([])
    expect(requests[1]!.instructions).toStartWith('You are xCode, an interactive AI coding CLI.\n\nCWD: ')
    expect(requests[1]!.instructions).toEndWith(`\n\n${append}`)
  })
}, 25_000)

test('Responses API applies a named agent role to the main request', async () => {
  await withResponsesCLI(async ({ requests, run }) => {
    const prompt = 'You are the fixture proofreader. Report spelling errors only.'
    const initialPrompt = 'Inspect the fixture as a proofreader.'
    const agents = JSON.stringify({ 'fixture-proofreader': {
      description: 'Proofreads the fixture.', prompt, initialPrompt, model: 'gpt-6.2-astra',
    } })
    expect(await run(['--agents', agents, '--agent', 'fixture-proofreader', '--tools', '']))
      .toMatchObject({ code: 0, stdout: expect.stringContaining(fixtureReply) })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ model: 'gpt-6.2-astra', instructions: prompt })
    const userText = requests[0]!.input.filter(item => item.role === 'user')
      .flatMap(item => item.content ?? []).map(block => block.text ?? '').join('\n')
    expect(userText).toContain(`${initialPrompt}\n\nCheck the fixture.`)
  })
}, 15_000)

test.skipIf(process.platform === 'win32')('a delegated agent runs its Stop hook as SubagentStop', async () => {
  const agentType = 'fixture-reviewer'
  await withResponsesCLI(async ({ dir, requests, run }) => {
    const agents = JSON.stringify({ [agentType]: {
      description: 'Reviews the fixture.',
      prompt: 'You are the delegated fixture reviewer.',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'cat >> agent-stop.jsonl' }] }] },
    } })
    expect(await run(['--agents', agents, '--tools', 'Agent', '--allowedTools', 'Agent']))
      .toMatchObject({ code: 0, stdout: expect.stringContaining(fixtureReply) })
    expect(requests).toHaveLength(3)
    expect(requests[2]!.input).toContainEqual({ type: 'function_call_output', call_id: 'call_1', output: expect.stringContaining('Delegated review complete.') })
    const hookOutput = (await readFile(join(dir, 'agent-stop.jsonl'), 'utf8')).trim()
    expect(JSON.parse(hookOutput)).toMatchObject({ hook_event_name: 'SubagentStop', agent_type: agentType })
  }, (_, turn) => responsesTurn(turn, turn === 1
    ? { name: 'Agent', args: { description: 'Review fixture', prompt: 'Review the fixture.', subagent_type: agentType } }
    : turn === 2 ? 'Delegated review complete.' : fixtureReply))
}, 15_000)

test('Responses API loads ancestor and CWD AGENTS.md in order and adds nested guidance only after Read', async () => {
  const ancestor = 'fixture-guidance-ancestor'
  const local = 'fixture-guidance-cwd'
  const nested = 'fixture-guidance-nested'
  const excluded = 'fixture-guidance-excluded'
  let target: string
  await withResponsesCLI(async ({ dir, requests, run }) => {
    const cwd = join(dir, 'project')
    const feature = join(cwd, 'feature')
    const deep = join(feature, 'deep')
    const excludedPath = join(deep, 'AGENTS.md')
    target = join(deep, 'fixture.txt')
    await mkdir(deep, { recursive: true })
    await Promise.all([
      writeFile(join(dir, 'AGENTS.md'), `${ancestor}\n`),
      writeFile(join(cwd, 'AGENTS.md'), `${local}\n`),
      writeFile(join(feature, 'AGENTS.md'), `${nested}\n`),
      writeFile(excludedPath, `${excluded}\n`),
      writeFile(target, 'Nested fixture contents.\n'),
    ])
    const readArgs = ['--tools', 'Read', '--allowedTools', 'Read']
    expect(await run(readArgs, cwd)).toMatchObject({ code: 0, stdout: expect.stringContaining(fixtureReply) })
    expect(await run([...readArgs, '--settings', JSON.stringify({ claudeMdExcludes: [excludedPath.replaceAll('\\', '/')] })], cwd))
      .toMatchObject({ code: 0, stdout: expect.stringContaining(fixtureReply) })
    expect(requests).toHaveLength(4)
    const markers = (body: RequestBody) => JSON.stringify(body.input).match(/fixture-guidance-(?:ancestor|cwd|nested|excluded)/g)
    expect(markers(requests[0]!)).toEqual([ancestor, local])
    expect(markers(requests[1]!)).toEqual([ancestor, local, nested, excluded])
    expect(markers(requests[2]!)).toEqual([ancestor, local])
    expect(markers(requests[3]!)).toEqual([ancestor, local, nested])
    expect(requests[3]!.input).toContainEqual({ type: 'function_call_output', call_id: 'call_3', output: expect.stringContaining('Nested fixture contents.') })
  }, (_, turn) => responsesTurn(turn, turn % 2 === 1 ? { name: 'Read', args: { file_path: target } } : fixtureReply))
}, 25_000)

test('Responses API sends image Read data inside structured function_call_output', async () => {
  // A 1x1 PNG fixture, small enough to pass through Read without resizing.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  let image: string
  await withResponsesCLI(async ({ dir, requests, run }) => {
    image = join(dir, 'pixel.png')
    await writeFile(image, Buffer.from(png, 'base64'))
    expect(await run(['--tools', 'Read', '--allowedTools', 'Read']))
      .toMatchObject({ code: 0, stdout: expect.stringContaining(fixtureReply) })
    expect(requests).toHaveLength(2)
    const output = requests[1]!.input.filter(item => item.type === 'function_call_output')
    expect(output).toEqual([{
      type: 'function_call_output', call_id: 'call_1',
      output: [{ type: 'input_image', image_url: `data:image/png;base64,${png}`, detail: 'auto' }],
    }])
    expect(requests[1]!.input.flatMap(item => item.content ?? []).some(block => block.type === 'input_image')).toBe(false)
  }, (_, turn) => responsesTurn(turn, turn === 1 ? { name: 'Read', args: { file_path: image } } : fixtureReply))
}, 15_000)

test('a USD limit with unpriced Responses credentials fails before an API request', async () => {
  await withResponsesCLI(async ({ requests, run }) => {
    const result = await run(['--tools', '', '--max-budget-usd', '0.01'])
    expect(result.code).toBe(1)
    expect(result.stdout + result.stderr).toContain('Cannot enforce --max-budget-usd')
    expect(requests).toHaveLength(0)
  })
}, 15_000)

for (const { status, errorCode, primaryAttempts, switches } of [
  { status: 503, errorCode: 'service_unavailable', primaryAttempts: 4, switches: true },
  { status: 429, errorCode: 'rate_limit_exceeded', primaryAttempts: 4, switches: false },
  { status: 401, errorCode: 'invalid_api_key', primaryAttempts: 1, switches: false },
]) {
  test(`Responses API ${switches ? 'switches to' : 'does not switch to'} the fallback model after HTTP ${status}`, async () => {
    const primary = 'gpt-6.2-sol'
    const fallback = 'gpt-6.2-astra'
    const message = `Fixture API failure (${status}).`
    await withResponsesCLI(async ({ requests, run }) => {
      const result = await run(['--tools', '', '--model', primary, '--fallback-model', fallback])
      expect(requests.map(body => body.model)).toEqual(
        [...Array.from({ length: primaryAttempts }, () => primary), ...(switches ? [fallback] : [])],
      )
      if (switches) {
        expect(result.code).toBe(0)
        expect(result.stdout).toContain(fixtureReply)
        expect(result.stdout).not.toContain(message)
      } else {
        expect(result.code).toBe(1)
        expect(result.stdout + result.stderr).toContain(message)
      }
    }, (body, turn) => body.model === fallback
      ? responsesTurn(turn, fixtureReply)
      : Response.json({ error: { code: errorCode, message } }, { status, headers: { 'Retry-After': '0.01' } }))
  }, 15_000)
}
