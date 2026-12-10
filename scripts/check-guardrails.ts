import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

type Config = {
  name: string
  slug: string
  org: string
  pitchMode: boolean
}

const STACKS = ['web', 'flutter', 'rust', 'go', 'fastapi'] as const

const WEB_RAW_PALETTE =
  /(?:^|[\s"'`:])(?:bg|text|border|ring|outline|fill|stroke|from|via|to)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-\d{2,3})?(?:\/[\d.]+)?(?=$|[\s"'`])/
const WEB_RAW_COLOR =
  /(?:bg|text|border|ring|outline|fill|stroke)-\[#|#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\s*\(/
const WEB_INLINE_COLOR =
  /style=\{\{[^}]*\b(?:color|background|backgroundColor|borderColor)\s*:/

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (
      entry === 'node_modules' ||
      entry === 'target' ||
      entry === 'dist' ||
      entry === 'build' ||
      entry === '.dart_tool' ||
      entry === '.venv' ||
      entry === '.git'
    ) {
      continue
    }
    const full = path.join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

function stripLineComments(line: string, hashComment = false): string {
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (hashComment && ch === '#') {
      return line.slice(0, i)
    }
    if (!hashComment && ch === '/' && line[i + 1] === '/') {
      if (i > 0 && line[i - 1] === ':') continue
      return line.slice(0, i)
    }
  }
  return line
}

function extractJsSpecifiers(source: string): string[] {
  const specs: string[] = []
  const staticRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of source.matchAll(staticRe)) specs.push(match[1])
  for (const match of source.matchAll(dynamicRe)) specs.push(match[1])
  return specs
}

function resolveWebImport(fileRel: string, spec: string): string {
  if (spec.startsWith('@/')) return `web/src/${spec.slice(2)}`
  if (spec.startsWith('./') || spec.startsWith('../')) {
    return path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), spec))
  }
  return spec
}

function extractDartUris(source: string): string[] {
  const uris: string[] = []
  const re = /^\s*(?:import|export|part)\s+['"]([^'"]+)['"]/gm
  for (const match of source.matchAll(re)) uris.push(match[1])
  return uris
}

function hasPitchOptOut(source: string): boolean {
  const head = source.split('\n').slice(0, 6).join('\n')
  return head.includes('pitch-mode: allow-custom-tokens')
}

export function runGuardrailChecks(repoRoot: string): string[] {
  const errors: string[] = []
  const rel = (abs: string) => toPosix(path.relative(repoRoot, abs))

  const cfgPath = path.join(repoRoot, 'kankal.json')
  let config: Config = { name: 'Kankal', slug: 'kankal', org: 'com.example', pitchMode: false }
  if (!existsSync(cfgPath)) {
    errors.push('kankal.json: missing root guardrail configuration file')
  } else {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as Partial<Config>
    if (typeof parsed.pitchMode !== 'boolean') {
      errors.push('kankal.json: "pitchMode" must be a boolean')
    } else {
      config = parsed as Config
    }
  }

  for (const doc of ['AGENTS.md', 'CLAUDE.md', 'STYLE.md']) {
    if (!existsSync(path.join(repoRoot, doc))) {
      errors.push(`${doc}: required root documentation file is missing`)
    }
  }

  const checkClaudePointer = (claudeRel: string) => {
    const full = path.join(repoRoot, claudeRel)
    if (!existsSync(full)) return
    const text = readFileSync(full, 'utf8')
    const lineCount = text.trim().split('\n').length
    if (lineCount > 15 || !text.includes('AGENTS.md')) {
      errors.push(`${claudeRel}: must remain a short (<=15 lines) pointer to AGENTS.md`)
    }
    if (text.includes('locator<')) {
      errors.push(`${claudeRel}: contains stale get_it locator instructions`)
    }
  }
  checkClaudePointer('CLAUDE.md')
  for (const stack of STACKS) {
    checkClaudePointer(`${stack}/CLAUDE.md`)
  }

  for (const stack of STACKS) {
    const stackDir = path.join(repoRoot, stack)
    if (!existsSync(stackDir)) continue
    if (!existsSync(path.join(stackDir, 'AGENTS.md'))) {
      errors.push(`${stack}/AGENTS.md: missing workspace rule file`)
    }
    if (!existsSync(path.join(repoRoot, '.github', 'workflows', `${stack}.yml`))) {
      errors.push(`.github/workflows/${stack}.yml: missing workflow for present stack '${stack}'`)
    }
  }

  // 1. Web checks
  for (const file of walk(path.join(repoRoot, 'web', 'src'))) {
    if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
    const fileRel = rel(file)
    if (fileRel.startsWith('web/src/api/gen/')) continue
    const isTestOrStory =
      /\.(?:test|spec|stories)\.tsx?$/.test(fileRel) || fileRel.startsWith('web/src/test/')
    const source = readFileSync(file, 'utf8')

    if (!isTestOrStory) {
      const specs = extractJsSpecifiers(source)
      const isComponent =
        fileRel.startsWith('web/src/components/') &&
        !fileRel.startsWith('web/src/components/showcase/')
      const isFeature = fileRel.startsWith('web/src/features/')

      for (const spec of specs) {
        const resolved = resolveWebImport(fileRel, spec)
        if (isComponent) {
          if (
            resolved.startsWith('web/src/features/') ||
            resolved.startsWith('web/src/app/') ||
            resolved.startsWith('web/src/api/') ||
            spec.startsWith('@connectrpc/')
          ) {
            errors.push(`${fileRel}: reusable component cannot import '${spec}'`)
          }
        }
        if (isFeature) {
          if (
            resolved.startsWith('web/src/api/gen/') ||
            resolved === 'web/src/api/workspaceApis' ||
            resolved === 'web/src/api/workspaceApis.ts' ||
            resolved === 'web/src/api/mockApis' ||
            resolved === 'web/src/api/mockApis.ts' ||
            spec.startsWith('@connectrpc/')
          ) {
            errors.push(`${fileRel}: feature screen cannot import transport/codegen '${spec}' directly`)
          }
        }
      }

      if (fileRel !== 'web/src/diagnostics/diagnostics.ts') {
        const lines = source.split('\n')
        lines.forEach((rawLine, idx) => {
          const line = stripLineComments(rawLine)
          if (/\bconsole\.(?:log|debug|info|warn|error|trace)\b/.test(line)) {
            errors.push(`${fileRel}:${idx + 1}: raw console.* is banned; use diagnostics.ts`)
          }
        })
      }

      if (isFeature) {
        const optedOut = hasPitchOptOut(source)
        if (optedOut && !config.pitchMode) {
          errors.push(
            `${fileRel}:1: 'pitch-mode: allow-custom-tokens' requires "pitchMode": true in kankal.json`,
          )
        } else if (!optedOut) {
          source.split('\n').forEach((rawLine, idx) => {
            const line = stripLineComments(rawLine)
            if (
              WEB_RAW_PALETTE.test(line) ||
              WEB_RAW_COLOR.test(line) ||
              WEB_INLINE_COLOR.test(line)
            ) {
              errors.push(
                `${fileRel}:${idx + 1}: raw color/palette detected; use DESIGN.md semantic tokens`,
              )
            }
          })
        }
      }
    }
  }

  // 2. Flutter checks
  const appDartPkg = `flutter_${config.slug.replace(/-/g, '_')}`
  for (const file of walk(path.join(repoRoot, 'flutter', 'packages'))) {
    if (!file.endsWith('.dart')) continue
    const fileRel = rel(file)
    if (fileRel.includes('/example/') || fileRel.includes('/test/')) continue
    const source = readFileSync(file, 'utf8')
    for (const uri of extractDartUris(source)) {
      const resolved =
        uri.startsWith('./') || uri.startsWith('../')
          ? path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), uri))
          : uri
      if (
        uri.startsWith('package:stacked/') ||
        uri.startsWith(`package:${appDartPkg}/`) ||
        resolved.startsWith('flutter/lib/')
      ) {
        errors.push(`${fileRel}: UI package cannot import application/Stacked URI '${uri}'`)
      }
    }
    source.split('\n').forEach((rawLine, idx) => {
      const line = stripLineComments(rawLine)
      if (
        /\b(?:print|debugPrint)\s*\(/.test(line) ||
        /['"]dart:developer['"]/.test(line) ||
        /\b(?:stdout|stderr)\.(?:write|writeln)\b/.test(line)
      ) {
        errors.push(`${fileRel}:${idx + 1}: raw print/developer log banned in UI package`)
      }
    })
  }

  for (const file of walk(path.join(repoRoot, 'flutter', 'lib'))) {
    if (!file.endsWith('.dart')) continue
    const fileRel = rel(file)
    const source = readFileSync(file, 'utf8')
    const isDiagnostics = fileRel.startsWith('flutter/lib/core/diagnostics/')
    const isFeature = fileRel.startsWith('flutter/lib/features/')

    if (!isDiagnostics) {
      source.split('\n').forEach((rawLine, idx) => {
        const line = stripLineComments(rawLine)
        if (
          /\b(?:print|debugPrint)\s*\(/.test(line) ||
          /['"]dart:developer['"]/.test(line) ||
          /\b(?:stdout|stderr)\.(?:write|writeln)\b/.test(line)
        ) {
          errors.push(`${fileRel}:${idx + 1}: raw print/developer log banned; use Diagnostics`)
        }
      })
    }

    if (isFeature) {
      for (const uri of extractDartUris(source)) {
        const resolved =
          uri.startsWith('./') || uri.startsWith('../')
            ? path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), uri))
            : uri
        if (
          uri.startsWith('package:http/') ||
          uri.startsWith('package:get_it/') ||
          resolved.startsWith('flutter/lib/core/workspace/')
        ) {
          errors.push(`${fileRel}: feature screen cannot import transport/locator '${uri}' directly`)
        }
      }
      const optedOut = hasPitchOptOut(source)
      if (optedOut && !config.pitchMode) {
        errors.push(
          `${fileRel}:1: 'pitch-mode: allow-custom-tokens' requires "pitchMode": true in kankal.json`,
        )
      }
      source.split('\n').forEach((rawLine, idx) => {
        const line = stripLineComments(rawLine)
        if (
          /\b(?:MaterialPageRoute|CupertinoPageRoute|PageRouteBuilder)\b/.test(line) ||
          /\bNavigator(?:\.of\([^)]*\))?\.push\s*\(/.test(line)
        ) {
          errors.push(`${fileRel}:${idx + 1}: use AppRoutes named navigation (pushNamed), not raw Route push`)
        }
        if (!optedOut) {
          if (
            /\bColor\s*\(\s*0x/i.test(line) ||
            /\bColor\.from(?:ARGB|RGBO)\s*\(/.test(line) ||
            /\bColors\.(?!transparent\b)[a-zA-Z]+/.test(line)
          ) {
            errors.push(
              `${fileRel}:${idx + 1}: raw Color/Colors.* banned; use Theme.of(context).colorScheme`,
            )
          }
        }
      })
    }
  }

  // 3. Go checks
  for (const file of walk(path.join(repoRoot, 'go'))) {
    if (!file.endsWith('.go') || file.endsWith('_test.go')) continue
    const fileRel = rel(file)
    const source = readFileSync(file, 'utf8')
    source.split('\n').forEach((rawLine, idx) => {
      const line = stripLineComments(rawLine)
      if (
        /\bfmt\.(?:Print|Println|Printf|Fprint|Fprintln|Fprintf)\b/.test(line) ||
        /\blog\.(?:Print|Println|Printf|Fatal|Fatalf|Fatalln|Panic|Panicf)\b/.test(line) ||
        /(?:^|[^\w.])(?:println|print)\s*\(/.test(line) ||
        /\bgin\.Default\s*\(/.test(line)
      ) {
        errors.push(
          `${fileRel}:${idx + 1}: raw print/log or gin.Default() banned; use gin.New() and slog fixed outcomes`,
        )
      }
    })
  }

  // 4. Rust checks
  for (const file of walk(path.join(repoRoot, 'rust', 'src'))) {
    if (!file.endsWith('.rs')) continue
    const fileRel = rel(file)
    const isBin = fileRel.startsWith('rust/src/bin/')
    const isCliOrMain = fileRel === 'rust/src/main.rs' || isBin
    const source = readFileSync(file, 'utf8')
    source.split('\n').forEach((rawLine, idx) => {
      const line = stripLineComments(rawLine)
      if (/\bdbg!\s*\(/.test(line) || (!isBin && /\b(?:println|print)!\s*\(/.test(line))) {
        errors.push(`${fileRel}:${idx + 1}: println!/print!/dbg! banned in service code; use tracing`)
      }
      if (!isCliOrMain && /\beprintln!\s*\(/.test(line)) {
        errors.push(`${fileRel}:${idx + 1}: eprintln! banned outside main/bin; use tracing`)
      }
    })
  }

  // 5. FastAPI checks
  for (const file of walk(path.join(repoRoot, 'fastapi', 'src'))) {
    if (!file.endsWith('.py')) continue
    const fileRel = rel(file)
    const source = readFileSync(file, 'utf8')
    source.split('\n').forEach((rawLine, idx) => {
      const line = stripLineComments(rawLine, true)
      if (/(?:^|[^\w.])print\s*\(/.test(line)) {
        errors.push(`${fileRel}:${idx + 1}: print() banned in FastAPI service; use structured telemetry`)
      }
      if (/\bgoogle\.generativeai\b/.test(line)) {
        errors.push(`${fileRel}:${idx + 1}: deprecated google.generativeai import is banned; use google.genai`)
      }
    })
  }

  return errors
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, '..')
  const errors = runGuardrailChecks(root)
  if (errors.length > 0) {
    console.error(`Guardrail check failed (${errors.length} violation${errors.length === 1 ? '' : 's'}):`)
    for (const err of errors) console.error(`  - ${err}`)
    process.exit(1)
  }
  console.log('Guardrails passed: all architecture, token, logging, and doc invariants hold.')
}
