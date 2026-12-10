import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function findProtoc(): string {
  const pathCheck = spawnSync('which', ['protoc'], { encoding: 'utf8' })
  if (pathCheck.status === 0 && pathCheck.stdout.trim()) {
    return pathCheck.stdout.trim()
  }
  const osTag =
    process.platform === 'darwin'
      ? 'macos'
      : process.platform === 'linux'
        ? 'linux'
        : process.platform === 'win32'
          ? 'win32'
          : ''
  const archTag =
    process.arch === 'arm64' ? 'aarch_64' : process.arch === 'x64' ? 'x86_64' : ''
  const cargoSrc = path.join(os.homedir(), '.cargo', 'registry', 'src')
  if (osTag && archTag && existsSync(cargoSrc)) {
    for (const indexDir of readdirSync(cargoSrc)) {
      const fullIndex = path.join(cargoSrc, indexDir)
      for (const crate of readdirSync(fullIndex)) {
        if (crate.startsWith(`protoc-bin-vendored-${osTag}-${archTag}-`)) {
          const bin = path.join(
            fullIndex,
            crate,
            'bin',
            process.platform === 'win32' ? 'protoc.exe' : 'protoc',
          )
          if (existsSync(bin)) return bin
        }
      }
    }
  }
  throw new Error(
    'protoc binary not found on PATH or in ~/.cargo vendored cache (run `cd rust && cargo fetch` first)',
  )
}

function findWorkspaceProtos(protoRoot: string): string[] {
  const out: string[] = []
  function walk(dir: string) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name === 'workspace.proto') out.push(full)
    }
  }
  walk(protoRoot)
  return out
}

export function generateWebProtos(repoRoot: string, checkOnly = false): void {
  const protoRoot = path.join(repoRoot, 'rust', 'proto')
  const webRoot = path.join(repoRoot, 'web')
  if (!existsSync(protoRoot) || !existsSync(webRoot)) return

  const protos = findWorkspaceProtos(protoRoot)
  if (protos.length === 0) {
    throw new Error('Expected workspace.proto under rust/proto/ when both rust/ and web/ exist')
  }

  const protoc = findProtoc()
  const plugin = path.join(webRoot, 'node_modules', '.bin', 'protoc-gen-es')
  if (!existsSync(plugin)) {
    throw new Error(`Missing ${plugin}; run 'cd web && bun install' first`)
  }

  const targetOut = checkOnly
    ? path.join(os.tmpdir(), `kankal-proto-check-${process.pid}`)
    : path.join(webRoot, 'src', 'api', 'gen')

  if (existsSync(targetOut)) rmSync(targetOut, { recursive: true, force: true })
  mkdirSync(targetOut, { recursive: true })

  try {
    const relProtos = protos.map((p) => path.relative(protoRoot, p))
    const res = spawnSync(
      protoc,
      [
        `-I=${protoRoot}`,
        `--plugin=protoc-gen-es=${plugin}`,
        `--es_out=${targetOut}`,
        '--es_opt=target=ts',
        ...relProtos,
      ],
      { cwd: protoRoot, encoding: 'utf8' },
    )
    if (res.status !== 0) {
      throw new Error(`protoc failed: ${res.stderr || res.stdout}`)
    }

    if (checkOnly) {
      const actualRoot = path.join(webRoot, 'src', 'api', 'gen')
      const expectedSet = new Set<string>()
      for (const relProto of relProtos) {
        const pbRel = relProto.replace(/\.proto$/, '_pb.ts')
        expectedSet.add(pbRel.split(path.sep).join('/'))
        const expectedFile = path.join(targetOut, pbRel)
        const actualFile = path.join(actualRoot, pbRel)
        if (!existsSync(actualFile)) {
          throw new Error(`Missing generated file web/src/api/gen/${pbRel}; run 'make proto'`)
        }
        if (readFileSync(expectedFile, 'utf8') !== readFileSync(actualFile, 'utf8')) {
          throw new Error(
            `Contract drift detected in web/src/api/gen/${pbRel}; run 'make proto' after .proto edits`,
          )
        }
      }
      if (existsSync(actualRoot)) {
        const findActual = (dir: string): string[] => {
          const found: string[] = []
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) found.push(...findActual(full))
            else if (entry.name.endsWith('.ts')) {
              found.push(path.relative(actualRoot, full).split(path.sep).join('/'))
            }
          }
          return found
        }
        for (const actualRel of findActual(actualRoot)) {
          if (!expectedSet.has(actualRel)) {
            throw new Error(
              `Orphan generated file web/src/api/gen/${actualRel}; run 'make proto' to clean`,
            )
          }
        }
      }
    }
  } finally {
    if (checkOnly && existsSync(targetOut)) {
      rmSync(targetOut, { recursive: true, force: true })
    }
  }
}

if (import.meta.main) {
  const checkOnly = process.argv.includes('--check')
  const root = path.resolve(import.meta.dir, '..')
  generateWebProtos(root, checkOnly)
  console.log(
    checkOnly
      ? 'Contract check passed: web/src/api/gen matches rust/proto.'
      : 'Regenerated web/src/api/gen from rust/proto.',
  )
}
