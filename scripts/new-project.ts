import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runGuardrailChecks } from './check-guardrails'

const VALID_STACKS = ['web', 'flutter', 'rust', 'go', 'fastapi'] as const
type Stack = (typeof VALID_STACKS)[number]

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.jar',
  '.keystore',
])

type Args = {
  name: string
  slug: string
  org: string
  stacks: Stack[]
  out: string
}

const ALLOWED_FLAGS = new Set(['name', 'slug', 'org', 'stacks', 'out'])

function parseArgs(argv: string[]): Args {
  const map = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key.startsWith('--')) {
      throw new Error(`Unexpected positional argument '${key}'`)
    }
    const flagName = key.slice(2)
    if (!ALLOWED_FLAGS.has(flagName)) {
      throw new Error(
        `Unknown flag '${key}'; allowed flags: --name, --slug, --org, --stacks, --out`,
      )
    }
    const val = argv[i + 1]
    if (!val || val.startsWith('--')) {
      throw new Error(`Missing value for ${key}`)
    }
    map.set(flagName, val)
    i += 1
  }
  const name = map.get('name')?.trim() ?? ''
  if (!name) {
    throw new Error(
      'Usage: bun scripts/new-project.ts --name "Acme" [--slug acme] [--org com.acme] [--stacks web,rust,fastapi] --out /path/to/Acme',
    )
  }
  if (/['"\\`\r\n$<>]/.test(name)) {
    throw new Error(
      'Invalid --name; quotes, backslashes, dollar signs, angle brackets, and newlines are disallowed',
    )
  }
  const defaultSlug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const slug = (map.get('slug') ?? defaultSlug).trim()
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(slug)) {
    throw new Error(`Invalid --slug '${slug}'; must match ^[a-z][a-z0-9-]{1,30}$`)
  }
  const org = (map.get('org') ?? 'com.example').trim()
  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(org)) {
    throw new Error(`Invalid --org '${org}'; expected reverse-DNS like com.acme`)
  }
  const rawStacks = (map.get('stacks') ?? 'web,rust')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (rawStacks.length === 0) {
    throw new Error('At least one stack must be specified in --stacks')
  }
  for (const s of rawStacks) {
    if (!VALID_STACKS.includes(s as Stack)) {
      throw new Error(`Unknown stack '${s}'; valid stacks: ${VALID_STACKS.join(',')}`)
    }
  }
  const out = path.resolve(map.get('out') ?? path.join(os.homedir(), 'Work', name))
  return { name, slug, org, stacks: rawStacks as Stack[], out }
}

function toPascal(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('')
}

function findProtoc(): string {
  const pathCheck = spawnSync('which', ['protoc'], { encoding: 'utf8' })
  if (pathCheck.status === 0 && pathCheck.stdout.trim()) return pathCheck.stdout.trim()
  const osTag =
    process.platform === 'darwin'
      ? 'macos'
      : process.platform === 'linux'
        ? 'linux'
        : process.platform === 'win32'
          ? 'win32'
          : ''
  const archTag = process.arch === 'arm64' ? 'aarch_64' : process.arch === 'x64' ? 'x86_64' : ''
  const cargoSrc = path.join(os.homedir(), '.cargo', 'registry', 'src')
  if (osTag && archTag && existsSync(cargoSrc)) {
    for (const idx of spawnSync('ls', [cargoSrc], { encoding: 'utf8' }).stdout
      .split('\n')
      .filter(Boolean)) {
      const fullIdx = path.join(cargoSrc, idx)
      for (const crate of spawnSync('ls', [fullIdx], { encoding: 'utf8' }).stdout
        .split('\n')
        .filter(Boolean)) {
        if (crate.startsWith(`protoc-bin-vendored-${osTag}-${archTag}-`)) {
          const bin = path.join(fullIdx, crate, 'bin', 'protoc')
          if (existsSync(bin)) return bin
        }
      }
    }
  }
  throw new Error('protoc binary not found')
}

export function scaffoldProject(templateRoot: string, args: Args): void {
  if (existsSync(args.out)) {
    throw new Error(`Destination already exists: ${args.out}`)
  }

  const kebab = args.slug
  const snake = args.slug.replace(/-/g, '_')
  const pascal = toPascal(args.slug)
  const upper = snake.toUpperCase()
  const androidPkg = `${args.org}.flutter_${snake}`
  const androidPath = androidPkg.replace(/\./g, '/')
  const appleBundle = `${args.org}.flutter${pascal}`
  const selected = new Set<string>(args.stacks)

  const ls = spawnSync('git', ['ls-files', '--cached'], {
    cwd: templateRoot,
    encoding: 'utf8',
  })
  if (ls.status !== 0) {
    throw new Error('Template root must be a Git repository')
  }
  const tracked = ls.stdout.split('\n').filter(Boolean)

  const replacements: Array<[string, string]> = [
    ['com.example.flutter_kankal', androidPkg],
    ['com.example.flutterKankal', appleBundle],
    ['kankal_ui_example', `${snake}_ui_example`],
    ['flutter_kankal', `flutter_${snake}`],
    ['Flutter Kankal', `Flutter ${args.name}`],
    ['KankalWidgetbook', `${pascal}Widgetbook`],
    ['proto/kankal/', `proto/${snake}/`],
    ['gen/kankal/', `gen/${snake}/`],
    ['kankal/workspace/v1', `${snake}/workspace/v1`],
    ['kankal/items/v1', `${snake}/items/v1`],
    ['kankal.json', 'kankal.json'],
    ['kankal_ui', `${snake}_ui`],
    ['kankal_ai', `${snake}_ai`],
    ['kankal-ai', `${kebab}-ai`],
    ['kankal_grpc', `${snake}_grpc`],
    ['kankal-grpc', `${kebab}-grpc`],
    ['kankal-web', `${kebab}-web`],
    ['kankal-go', `${kebab}-go`],
    ['kankal/go', `${kebab}/go`],
    ['kankal.workspace.v1', `${snake}.workspace.v1`],
    ['kankal.items.v1', `${snake}.items.v1`],
    ['kankal_workspace', `${snake}_workspace`],
    ['kankal_test', `${snake}_test`],
    ['kankal_session', `${snake}_session`],
    ['kankal_pgdata', `${snake}_pgdata`],
    ['kankal_descriptor', `${snake}_descriptor`],
    ['KANKAL_', `${upper}_`],
    ['KANKAL', upper],
    ['KankalApp', `${pascal}App`],
    ['_KankalAppState', `_${pascal}AppState`],
    ['Kankal', args.name],
    ['kankal', kebab],
  ].sort((a, b) => b[0].length - a[0].length)

  const replaceMap = new Map<string, string>(replacements)
  const singlePassRegex = new RegExp(
    replacements.map(([key]) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
    'g',
  )

  function mapRelPath(relPath: string): string | null {
    if (
      relPath.startsWith('docs/archive/') ||
      relPath.startsWith('marketing/screenshots/') ||
      relPath === 'scripts/new-project.ts'
    ) {
      return null
    }
    if ((!selected.has('web') || !selected.has('rust')) &&
      (relPath === 'compose.yaml' || relPath === 'Caddyfile' || relPath === 'scripts/dev.ts')
    ) {
      return null
    }
    if (!selected.has('rust') && !selected.has('go') && relPath === 'scripts/run-db-tests.ts') {
      return null
    }
    for (const s of VALID_STACKS) {
      if (relPath.startsWith(`${s}/`) && !selected.has(s)) return null
      if (relPath === `.github/workflows/${s}.yml` && !selected.has(s)) return null
    }

    let outRel = relPath
    outRel = outRel.replace(
      'flutter/android/app/src/main/kotlin/com/example/flutter_kankal/',
      `flutter/android/app/src/main/kotlin/${androidPath}/`,
    )
    outRel = outRel.replace('flutter/packages/kankal_ui/', `flutter/packages/${snake}_ui/`)
    outRel = outRel.replace('/kankal_ui.dart', `/${snake}_ui.dart`)
    outRel = outRel.replace('/kankal_ui_test.dart', `/${snake}_ui_test.dart`)
    outRel = outRel.replace('rust/proto/kankal/', `rust/proto/${snake}/`)
    outRel = outRel.replace('web/src/api/gen/kankal/', `web/src/api/gen/${snake}/`)
    outRel = outRel.replace('fastapi/src/kankal_ai/', `fastapi/src/${snake}_ai/`)
    return outRel
  }

  for (const relPath of tracked) {
    const srcAbs = path.join(templateRoot, relPath)
    if (!existsSync(srcAbs)) continue
    const destRel = mapRelPath(relPath)
    if (!destRel) continue
    const destAbs = path.join(args.out, destRel)
    mkdirSync(path.dirname(destAbs), { recursive: true })

    const ext = path.extname(relPath).toLowerCase()
    if (BINARY_EXTS.has(ext)) {
      copyFileSync(srcAbs, destAbs)
      continue
    }

    const isXmlLike =
      ext === '.plist' ||
      ext === '.xml' ||
      ext === '.xib' ||
      ext === '.storyboard' ||
      ext === '.html'

    const content = readFileSync(srcAbs, 'utf8').replace(singlePassRegex, (matched) => {
      const replaced = replaceMap.get(matched) ?? matched
      return isXmlLike ? replaced.replace(/&/g, '&amp;') : replaced
    })
    writeFileSync(destAbs, content, 'utf8')
  }

  // Write canonical kankal.json
  writeFileSync(
    path.join(args.out, 'kankal.json'),
    `${JSON.stringify({ name: args.name, slug: kebab, org: args.org, pitchMode: false }, null, 2)}\n`,
  )

  // If web is selected WITHOUT rust, decouple web/src/main.tsx and web.yml cleanly
  if (selected.has('web') && !selected.has('rust')) {
    const mainTsx = path.join(args.out, 'web', 'src', 'main.tsx')
    if (existsSync(mainTsx)) {
      const updatedMain = readFileSync(mainTsx, 'utf8')
        .replace(
          /import\s*\{\s*createWorkspaceApis\s*\}\s*from\s*['"](?:@|\.)\/api\/workspaceApis['"]/,
          "import { createMockApis } from './api/mockApis'",
        )
        .replace('createWorkspaceApis()', 'createMockApis()')
      if (!updatedMain.includes("import { createMockApis } from './api/mockApis'")) {
        throw new Error('Failed to decouple web/src/main.tsx from workspaceApis')
      }
      writeFileSync(mainTsx, updatedMain, 'utf8')
    }
    const webGenDir = path.join(args.out, 'web', 'src', 'api', 'gen')
    rmSync(webGenDir, { recursive: true, force: true })
    const wsApi = path.join(args.out, 'web', 'src', 'api', 'workspaceApis.ts')
    const wsTest = path.join(args.out, 'web', 'src', 'api', 'workspaceApis.test.ts')
    rmSync(wsApi, { force: true })
    rmSync(wsTest, { force: true })
    const webYml = path.join(args.out, '.github', 'workflows', 'web.yml')
    if (existsSync(webYml)) {
      writeFileSync(
        webYml,
        `name: Web\n\non:\n  push:\n    paths:\n      - 'web/**'\n      - '.github/workflows/web.yml'\n  pull_request:\n    paths:\n      - 'web/**'\n      - '.github/workflows/web.yml'\n  workflow_dispatch:\n\npermissions:\n  contents: read\n\nconcurrency:\n  group: web-\${{ github.workflow }}-\${{ github.ref }}\n  cancel-in-progress: true\n\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    defaults:\n      run:\n        working-directory: web\n    steps:\n      - uses: actions/checkout@v7\n      - uses: oven-sh/setup-bun@v2\n        with:\n          bun-version: '1.3.12'\n      - run: bun install --frozen-lockfile\n      - run: bun run lint\n      - run: bun run test\n      - run: bun run typecheck\n      - run: bun run build\n      - run: bun run build:storybook\n`,
      )
    }
  }

  // If both web and rust are selected, regenerate workspace_pb.ts so Base64 fileDesc matches new package!
  if (selected.has('web') && selected.has('rust')) {
    const protoc = findProtoc()
    const plugin = path.join(templateRoot, 'web', 'node_modules', '.bin', 'protoc-gen-es')
    if (!existsSync(plugin)) {
      throw new Error(`Missing ${plugin}; run 'cd web && bun install' in the Kankal template first`)
    }
    const protoRoot = path.join(args.out, 'rust', 'proto')
    const genOut = path.join(args.out, 'web', 'src', 'api', 'gen')
    rmSync(genOut, { recursive: true, force: true })
    mkdirSync(genOut, { recursive: true })
    const relProto = path.join(snake, 'workspace', 'v1', 'workspace.proto')
    const res = spawnSync(
      protoc,
      [
        `-I=${protoRoot}`,
        `--plugin=protoc-gen-es=${plugin}`,
        `--es_out=${genOut}`,
        '--es_opt=target=ts',
        relProto,
      ],
      { cwd: protoRoot, encoding: 'utf8' },
    )
    if (res.status !== 0) {
      throw new Error(`Failed to regenerate protobuf client: ${res.stderr}`)
    }
  }

  const preCommit = path.join(args.out, '.githooks', 'pre-commit')
  if (existsSync(preCommit)) chmodSync(preCommit, 0o755)
  spawnSync('git', ['init', '-q'], { cwd: args.out })
  spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: args.out })

  const checkSpawn = spawnSync('bun', ['scripts/check-guardrails.ts'], {
    cwd: args.out,
    encoding: 'utf8',
  })
  if (checkSpawn.status !== 0) {
    throw new Error(
      `Scaffolded project failed its own guardrail verification:\n${checkSpawn.stderr || checkSpawn.stdout}`,
    )
  }
  const guardrailErrors = runGuardrailChecks(args.out)
  if (guardrailErrors.length > 0) {
    throw new Error(
      `Scaffolded project failed guardrail verification:\n${guardrailErrors.join('\n')}`,
    )
  }
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2))
  const templateRoot = path.resolve(import.meta.dir, '..')
  scaffoldProject(templateRoot, args)
  console.log(`Created ${args.name} (${args.stacks.join(', ')}) at ${args.out}`)
  console.log(`Next steps:\n  cd ${args.out}\n  make check`)
}
