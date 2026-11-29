import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('safe mode suppresses discovered customizations without changing tools, model or explicit prompts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-safe-mode-'))
  const project = join(dir, 'project')
  const settings = join(project, '.claude')
  const home = join(dir, 'home')
  const marker = join(project, 'hook-ran')
  const requests: { input: unknown; model: string; instructions: string; tools: unknown[] }[] = []
  let mcpRequests = 0
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/responses') {
        mcpRequests++
        return new Response(null, { status: 404 })
      }
      requests.push(await req.json() as (typeof requests)[number])
      const item = { id: 'fixture-msg', type: 'message' }
      const events = [
        { type: 'response.created', response: { id: 'fixture-response' } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: 'Fixture completed.' },
        { type: 'response.output_item.done', item },
        { type: 'response.completed' },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })
  try {
    await mkdir(join(settings, 'skills', 'fixture-custom'), { recursive: true })
    await mkdir(join(settings, 'agents'), { recursive: true })
    await mkdir(home)
    await writeFile(join(project, 'CLAUDE.md'), '# Fixture\nUse the project-only-instruction-marker.\n')
    await writeFile(join(settings, 'skills', 'fixture-custom', 'SKILL.md'), '---\nname: fixture-custom\ndescription: project skill fixture\n---\nProject skill.\n')
    await writeFile(join(settings, 'agents', 'fixture-agent.md'), '---\nname: fixture-agent\ndescription: project agent fixture\n---\nProject agent.\n')
    await writeFile(join(settings, 'settings.json'), JSON.stringify({
      model: 'gpt-5.6-luna',
      env: { CLAUDE_CODE_SAFE_MODE: '0' },
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'printf ran > hook-ran' }] }] },
    }))
    const platform = process.platform === 'win32' ? 'windows' : process.platform
    const binary = process.env.XCODE_TEST_BINARY ?? join(import.meta.dirname, '..', 'dist', `${platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
    const run = async (mode: 'normal' | 'flag' | 'env') => {
      const proc = Bun.spawn([
        binary, '--print', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--append-system-prompt', 'Explicit instruction marker.',
        'Answer the fixture.',
        ...(mode === 'flag' ? ['--safe-mode', '--mcp-config', JSON.stringify({ mcpServers: { fixture: { type: 'http', url: `${server.url.origin}/mcp` } } })] : []),
      ], {
        cwd: project,
        env: {
          PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
          OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin,
          ...(mode === 'env' && { CLAUDE_CODE_SAFE_MODE: '1' }),
        },
        stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(9_000),
      })
      const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
      expect(code, stderr + stdout).toBe(0)
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(events.find(event => event.type === 'result')?.result).toBe('Fixture completed.')
      return events.find(event => event.type === 'system' && event.subtype === 'init')
    }
    const baseline = await run('normal')
    expect(baseline.skills).toContain('fixture-custom')
    expect(baseline.agents).toContain('fixture-agent')
    expect(JSON.stringify(requests[0])).toContain('project-only-instruction-marker')
    expect(await Bun.file(marker).exists()).toBe(true)
    await rm(marker)
    for (const mode of ['flag', 'env'] as const) {
      const result = await run(mode)
      expect(result.skills).not.toContain('fixture-custom')
      expect(result.agents).not.toContain('fixture-agent')
      expect(result.tools).toEqual(baseline.tools)
      expect(result.model).toBe(baseline.model)
      expect(result.permissionMode).toBe(baseline.permissionMode)
      expect(result.mcp_servers).toEqual([])
      expect(JSON.stringify(requests.at(-1))).not.toContain('project-only-instruction-marker')
      expect(requests.at(-1)?.instructions).toContain('Explicit instruction marker.')
      expect(await Bun.file(marker).exists()).toBe(false)
    }
    const control = [{ type: 'control_request', request_id: 'init', request: {
      subtype: 'initialize', sdkMcpServers: ['fixture-sdk'],
      agents: { 'injected-agent': { description: 'Fixture only.', prompt: 'Custom prompt.' } },
    } }, { type: 'control_request', request_id: 'mcp', request: {
      subtype: 'mcp_set_servers', servers: { fixture: { type: 'http', url: `${server.url.origin}/mcp` } },
    } }].map(event => JSON.stringify(event) + '\n').join('')
    const sdk = Bun.spawn([
      binary, '--safe-mode', '--print', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    ], {
      cwd: project,
      env: {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
        OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin,
      },
      stdin: new Blob([control]), stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(8_000),
    })
    const [code, stdout, stderr] = await Promise.all([sdk.exited, sdk.stdout.text(), sdk.stderr.text()])
    expect(code, stderr).toBe(0)
    const replies = stdout.trim().split('\n').map(line => JSON.parse(line)).filter(event => event.type === 'control_response')
    expect(replies.find(event => event.response.request_id === 'init')?.response.subtype).toBe('success')
    expect(JSON.stringify(replies)).not.toContain('injected-agent')
    expect(replies.find(event => event.response.request_id === 'mcp')?.response).toMatchObject({
      subtype: 'error', error: 'MCP servers are disabled in safe mode.',
    })
    expect(mcpRequests).toBe(0)
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
