import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [referencePath, candidatePath, ...extra] = process.argv.slice(2)
if (!referencePath || !candidatePath || extra.length > 0) {
  console.error('Usage: bun script/parity-inventory.ts <reference-binary> <xcode-binary>')
  process.exit(2)
}

const initRequest = JSON.stringify({ type: 'control_request', request_id: 'parity', request: { subtype: 'initialize' } }) + '\n'
const dir = await mkdtemp(join(tmpdir(), 'xcode-parity-'))
const cwd = join(dir, 'project')

async function inspect(binary: string, name: string) {
  const home = join(dir, name)
  await mkdir(home)
  const env = {
    PATH: process.env.PATH,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, TERM: 'dumb', CI: '1',
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
    ANTHROPIC_API_KEY: 'local-test-only', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
    OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: 'http://127.0.0.1:1',
  }
  async function run(args: string[], input?: string): Promise<string> {
    const proc = Bun.spawn([resolve(binary), ...args], {
      cwd, env, stdin: input === undefined ? 'ignore' : new Blob([input]),
      stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
    })
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    if (code !== 0) throw new Error(`${name} ${args[0]} exited ${code}: ${stderr.trim().slice(0, 400)}`)
    return stdout
  }
  const version = (await run(['--version'])).trim()
  const help = await run(['--help'])
  const response = await run(['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], initRequest)
  const payload = response.split('\n').filter(line => line.trim()).map(line => JSON.parse(line)).find(event =>
    event.type === 'control_response' && event.response?.request_id === 'parity' && event.response?.subtype === 'success',
  )?.response?.response
  if (!Array.isArray(payload?.commands)) throw new Error(`${name} did not list commands in initialize`)
  return {
    version,
    helpOptions: new Set(Array.from(help.matchAll(/^\s+(?:-[a-zA-Z], )?(--[\w-]+)/gm), match => match[1]!)),
    sdkCommands: new Set<string>(payload.commands.flatMap((command: unknown) => {
      if (typeof command === 'string') return [command]
      if (typeof command === 'object' && command !== null && 'name' in command && typeof command.name === 'string') return [command.name]
      return []
    })),
    sdkInitializeFields: new Set(Object.keys(payload)),
  }
}

function compare(ref: Set<string>, candidate: Set<string>) {
  return {
    reference: ref.size,
    candidate: candidate.size,
    shared: [...ref].filter(name => candidate.has(name)).length,
    referenceOnly: [...ref].filter(name => !candidate.has(name)).sort(),
    candidateOnly: [...candidate].filter(name => !ref.has(name)).sort(),
  }
}

try {
  await mkdir(cwd)
  const ref = await inspect(referencePath, 'reference')
  const candidate = await inspect(candidatePath, 'candidate')
  console.log(JSON.stringify({
    reference: ref.version, candidate: candidate.version,
    helpOptions: compare(ref.helpOptions, candidate.helpOptions),
    sdkCommands: compare(ref.sdkCommands, candidate.sdkCommands),
    sdkInitializeFields: compare(ref.sdkInitializeFields, candidate.sdkInitializeFields),
  }, null, 2))
} finally {
  await rm(dir, { recursive: true, force: true })
}
