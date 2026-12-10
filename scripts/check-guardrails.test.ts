import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runGuardrailChecks } from './check-guardrails'
import { isSafeLoopbackDb } from './dev'

const tempDirs: string[] = []

function makeFixture(pitchMode = false): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kankal-guardrails-'))
  tempDirs.push(dir)
  writeFileSync(
    path.join(dir, 'kankal.json'),
    JSON.stringify({ name: 'Kankal', slug: 'kankal', org: 'com.example', pitchMode }),
  )
  writeFileSync(path.join(dir, 'AGENTS.md'), '# Guide\n')
  writeFileSync(path.join(dir, 'CLAUDE.md'), 'See AGENTS.md\n')
  writeFileSync(path.join(dir, 'STYLE.md'), '# Style\n')
  mkdirSync(path.join(dir, '.github/workflows'), { recursive: true })
  for (const stack of ['web', 'flutter', 'go', 'rust', 'fastapi']) {
    mkdirSync(path.join(dir, stack), { recursive: true })
    writeFileSync(path.join(dir, stack, 'AGENTS.md'), `# ${stack}\n`)
    writeFileSync(path.join(dir, '.github/workflows', `${stack}.yml`), 'name: ci\n')
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('check-guardrails', () => {
  test('blocks relative import bypasses and raw console/palette drift in web', () => {
    const dir = makeFixture(false)
    mkdirSync(path.join(dir, 'web/src/components/common'), { recursive: true })
    mkdirSync(path.join(dir, 'web/src/features/items'), { recursive: true })
    writeFileSync(
      path.join(dir, 'web/src/components/common/card.tsx'),
      `import { x } from '../../features/items/page'\nexport const C = () => null\n`,
    )
    writeFileSync(
      path.join(dir, 'web/src/features/items/page.tsx'),
      `import { WorkspaceService } from '../../api/gen/workspace_pb'\nconsole.log('leak')\nexport const P = () => <div className="bg-blue-500">Hi</div>\n`,
    )
    const errors = runGuardrailChecks(dir)
    expect(errors.some((e) => e.includes('reusable component cannot import'))).toBe(true)
    expect(errors.some((e) => e.includes('cannot import transport/codegen'))).toBe(true)
    expect(errors.some((e) => e.includes('raw console.* is banned'))).toBe(true)
    expect(errors.some((e) => e.includes('raw color/palette detected'))).toBe(true)
  })

  test('blocks agent self-exemption with pitch-mode header unless kankal.json enables pitchMode', () => {
    const lockedDir = makeFixture(false)
    mkdirSync(path.join(lockedDir, 'web/src/features/hero'), { recursive: true })
    writeFileSync(
      path.join(lockedDir, 'web/src/features/hero/hero.tsx'),
      `// pitch-mode: allow-custom-tokens\nexport const H = () => <div className="bg-emerald-500" />\n`,
    )
    const lockedErrors = runGuardrailChecks(lockedDir)
    expect(lockedErrors.some((e) => e.includes('requires "pitchMode": true'))).toBe(true)

    const unlockedDir = makeFixture(true)
    mkdirSync(path.join(unlockedDir, 'web/src/features/hero'), { recursive: true })
    writeFileSync(
      path.join(unlockedDir, 'web/src/features/hero/hero.tsx'),
      `// pitch-mode: allow-custom-tokens\nexport const H = () => <div className="bg-emerald-500" />\n`,
    )
    expect(runGuardrailChecks(unlockedDir)).toEqual([])
  })

  test('catches Flutter raw routes/colors and Go gin.Default/fmt.Println leaks', () => {
    const dir = makeFixture(false)
    mkdirSync(path.join(dir, 'flutter/lib/features/items'), { recursive: true })
    writeFileSync(
      path.join(dir, 'flutter/lib/features/items/view.dart'),
      `import 'dart:developer';\nvoid go(c) { Navigator.of(c).push(MaterialPageRoute(builder: (_) => c)); final x = Colors.red; }\n`,
    )
    mkdirSync(path.join(dir, 'go/internal'), { recursive: true })
    writeFileSync(
      path.join(dir, 'go/internal/srv.go'),
      `package internal\nfunc S() { r := gin.Default(); fmt.Println(r) }\n`,
    )
    const errors = runGuardrailChecks(dir)
    expect(errors.some((e) => e.includes('raw print/developer log banned'))).toBe(true)
    expect(errors.some((e) => e.includes('use AppRoutes named navigation'))).toBe(true)
    expect(errors.some((e) => e.includes('raw Color/Colors.* banned'))).toBe(true)
    expect(errors.some((e) => e.includes('gin.Default() banned'))).toBe(true)
  })

  test('isSafeLoopbackDb blocks remote host query overrides and multi-host URLs', () => {
    expect(isSafeLoopbackDb('postgres://kankal:pass@127.0.0.1:54329/kankal_workspace')).toBe(true)
    expect(isSafeLoopbackDb('postgres:///kankal_workspace?host=/tmp/pgsock')).toBe(true)
    expect(isSafeLoopbackDb('postgres://127.0.0.1:5432/db?host=prod.db.example.com')).toBe(false)
    expect(isSafeLoopbackDb('postgres://127.0.0.1:5432/db?hostaddr=203.0.113.10')).toBe(false)
    expect(isSafeLoopbackDb('postgres://127.0.0.1,prod.db.example.com:5432/db')).toBe(false)
  })

  test('blocks string-comment bypasses, feature transport imports, package logs, and deprecated Gemini SDK', () => {
    const dir = makeFixture(false)
    mkdirSync(path.join(dir, 'web/src/features/auth'), { recursive: true })
    writeFileSync(
      path.join(dir, 'web/src/features/auth/leak.tsx'),
      `import { createWorkspaceApis } from '@/api/workspaceApis'\nconst s = '//'; console.log(s)\n`,
    )
    mkdirSync(path.join(dir, 'flutter/packages/kankal_ui/lib'), { recursive: true })
    writeFileSync(
      path.join(dir, 'flutter/packages/kankal_ui/lib/noisy.dart'),
      `void f() { final s = '//'; print(s); }\n`,
    )
    mkdirSync(path.join(dir, 'flutter/lib/features/items'), { recursive: true })
    writeFileSync(
      path.join(dir, 'flutter/lib/features/items/direct.dart'),
      `import 'package:http/http.dart' as http;\n`,
    )
    mkdirSync(path.join(dir, 'fastapi/src/kankal_ai'), { recursive: true })
    writeFileSync(
      path.join(dir, 'fastapi/src/kankal_ai/bad.py'),
      `import google.generativeai as genai\nx = '#'; print(x)\n`,
    )
    writeFileSync(
      path.join(dir, 'kankal.json'),
      JSON.stringify({ name: 'Test', slug: 'test', org: 'com.example', pitchMode: 'yes' }),
    )
    const errors = runGuardrailChecks(dir)
    expect(errors.some((e) => e.includes('"pitchMode" must be a boolean'))).toBe(true)
    expect(errors.some((e) => e.includes("cannot import transport/codegen '@/api/workspaceApis'"))).toBe(true)
    expect(errors.some((e) => e.includes('raw console.* is banned'))).toBe(true)
    expect(errors.some((e) => e.includes('raw print/developer log banned in UI package'))).toBe(true)
    expect(errors.some((e) => e.includes("cannot import transport/locator 'package:http/http.dart'"))).toBe(true)
    expect(errors.some((e) => e.includes('deprecated google.generativeai import is banned'))).toBe(true)
    expect(errors.some((e) => e.includes('print() banned in FastAPI service'))).toBe(true)
  })
})
