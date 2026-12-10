import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dir, '..')
const DEV_DIR = path.join(ROOT, '.dev')
const PG_DIR = path.join(DEV_DIR, 'postgres')
const PG_LOG = path.join(DEV_DIR, 'postgres.log')
const PG_PASS_FILE = path.join(DEV_DIR, 'pgpass')
const LOCAL_PG_PORT = 54329

function isTcpOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    socket.setTimeout(600)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    const fail = () => {
      socket.destroy()
      resolve(false)
    }
    socket.once('error', fail)
    socket.once('timeout', fail)
  })
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isSafeLoopbackDb(dbUrl: string): boolean {
  try {
    const schemeEnd = dbUrl.indexOf('://')
    if (schemeEnd === -1) return false
    const afterScheme = dbUrl.slice(schemeEnd + 3)
    const authorityEnd = afterScheme.search(/[/?#]/)
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd)
    const hostPortPart = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority
    if (hostPortPart.includes(',')) {
      return false
    }

    const parsed = new URL(dbUrl)
    for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
      const key = rawKey.toLowerCase()
      if (key === 'hostaddr' || key === 'target_session_attrs') {
        return false
      }
      if (key === 'host') {
        const val = rawVal.trim()
        if (!val || val.includes(',')) return false
        if (!val.startsWith('/') && !LOOPBACK_HOSTS.has(val.toLowerCase())) {
          return false
        }
      }
    }

    const host = parsed.hostname.toLowerCase()
    if (LOOPBACK_HOSTS.has(host)) {
      return true
    }
    const queryHosts = parsed.searchParams.getAll('host')
    return (
      host === '' &&
      queryHosts.length > 0 &&
      queryHosts.every((h) => h.startsWith('/') && !h.includes(','))
    )
  } catch {
    return false
  }
}

async function ensureLocalPostgres(): Promise<{
  url: string
  managedCluster: boolean
  stopPgOnExit: boolean
}> {
  if (process.env.KANKAL_DATABASE_URL) {
    return {
      url: process.env.KANKAL_DATABASE_URL,
      managedCluster: false,
      stopPgOnExit: false,
    }
  }

  mkdirSync(DEV_DIR, { recursive: true, mode: 0o700 })
  chmodSync(DEV_DIR, 0o700)

  let password = ''
  if (existsSync(PG_PASS_FILE)) {
    password = readFileSync(PG_PASS_FILE, 'utf8').trim()
  } else {
    password = randomBytes(18).toString('hex')
    writeFileSync(PG_PASS_FILE, password, { mode: 0o600 })
  }

  if (!existsSync(path.join(PG_DIR, 'PG_VERSION'))) {
    const pwTmp = path.join(DEV_DIR, '.initpw')
    writeFileSync(pwTmp, `${password}\n`, { mode: 0o600 })
    const init = spawnSync(
      'initdb',
      [
        '-D',
        PG_DIR,
        '-U',
        'kankal',
        '--pwfile',
        pwTmp,
        '--auth-local=scram-sha-256',
        '--auth-host=scram-sha-256',
        '--encoding=UTF8',
      ],
      { stdio: 'inherit' },
    )
    rmSync(pwTmp, { force: true })
    if (init.status !== 0) {
      throw new Error('Failed to initialize local .dev/postgres cluster')
    }
  }

  const running = await isTcpOpen('127.0.0.1', LOCAL_PG_PORT)
  if (!running) {
    const start = spawnSync(
      'pg_ctl',
      [
        '-D',
        PG_DIR,
        '-l',
        PG_LOG,
        '-o',
        `-h 127.0.0.1 -p ${LOCAL_PG_PORT} -k ${DEV_DIR}`,
        'start',
      ],
      { stdio: 'inherit' },
    )
    if (start.status !== 0) {
      throw new Error('Failed to start local .dev/postgres cluster')
    }
  }

  const env = { ...process.env, PGPASSWORD: password }
  const dbCheck = spawnSync(
    'psql',
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(LOCAL_PG_PORT),
      '-U',
      'kankal',
      '-d',
      'postgres',
      '-tAc',
      "SELECT 1 FROM pg_database WHERE datname = 'kankal_workspace'",
    ],
    { env, encoding: 'utf8' },
  )
  if (!dbCheck.stdout.includes('1')) {
    const created = spawnSync(
      'psql',
      [
        '-h',
        '127.0.0.1',
        '-p',
        String(LOCAL_PG_PORT),
        '-U',
        'kankal',
        '-d',
        'postgres',
        '-c',
        'CREATE DATABASE kankal_workspace',
      ],
      { env, stdio: 'inherit' },
    )
    if (created.status !== 0) {
      throw new Error('Failed to create kankal_workspace database in managed .dev/postgres')
    }
  }

  return {
    url: `postgres://kankal:${password}@127.0.0.1:${LOCAL_PG_PORT}/kankal_workspace`,
    managedCluster: true,
    stopPgOnExit: !running,
  }
}

async function main() {
  const { url: dbUrl, managedCluster, stopPgOnExit } = await ensureLocalPostgres()
  if (!isSafeLoopbackDb(dbUrl)) {
    throw new Error('make dev refuses to run against non-loopback databases')
  }

  const rustAddr = process.env.KANKAL_ADDR ?? '127.0.0.1:50051'
  const rustEnv = {
    ...process.env,
    KANKAL_DATABASE_URL: dbUrl,
    KANKAL_ADDR: rustAddr,
    CARGO_INCREMENTAL: '0',
    CARGO_PROFILE_DEV_DEBUG: '0',
  }

  const stopManagedPg = () => {
    if (stopPgOnExit) {
      spawnSync('pg_ctl', ['-D', PG_DIR, 'stop', '-m', 'fast'], { stdio: 'ignore' })
    }
  }

  // Only auto-seed demo@example.com when make dev owns the managed .dev/postgres cluster.
  if (managedCluster) {
    const seed = spawnSync(
      'cargo',
      [
        'run',
        '--locked',
        '--bin',
        'create-workspace-account',
        '--',
        '--if-absent',
        '--password-stdin',
        'demo@example.com',
      ],
      {
        cwd: path.join(ROOT, 'rust'),
        env: rustEnv,
        input: 'correct-horse-battery\n',
        stdio: ['pipe', 'inherit', 'inherit'],
      },
    )
    if (seed.status !== 0) {
      stopManagedPg()
      throw new Error('Failed to seed workspace demo account')
    }
  } else {
    console.log('External KANKAL_DATABASE_URL detected; skipping automatic demo account seeding.')
  }

  console.log(`Starting Rust workspace server on ${rustAddr}...`)
  let rustExitedEarly = false
  const rustProc = spawn('cargo', ['run', '--locked', '--bin', 'kankal-grpc'], {
    cwd: path.join(ROOT, 'rust'),
    env: rustEnv,
    stdio: 'inherit',
  })
  rustProc.once('exit', () => {
    rustExitedEarly = true
  })

  const readyUrl = `http://${rustAddr}/ready`
  let rustReady = false
  for (let i = 0; i < 60; i += 1) {
    if (rustExitedEarly) break
    try {
      const resp = await fetch(readyUrl)
      if (resp.ok) {
        rustReady = true
        break
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500))
  }
  if (!rustReady) {
    rustProc.kill('SIGTERM')
    stopManagedPg()
    throw new Error(`Rust workspace server failed to become ready on ${rustAddr}`)
  }

  console.log('Starting Vite web dev server (demo login: demo@example.com / correct-horse-battery)...')
  const webProc = spawn('bun', ['run', 'dev'], {
    cwd: path.join(ROOT, 'web'),
    env: process.env,
    stdio: 'inherit',
  })

  let shuttingDown = false
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return
    shuttingDown = true
    webProc.kill('SIGTERM')
    rustProc.kill('SIGTERM')
    const waitExit = (proc: ReturnType<typeof spawn>) =>
      new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.killed) {
          resolve()
          return
        }
        const timer = setTimeout(resolve, 1500)
        proc.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    Promise.all([waitExit(webProc), waitExit(rustProc)]).finally(() => {
      stopManagedPg()
      process.exit(exitCode)
    })
  }

  process.on('SIGINT', () => shutdown(0))
  process.on('SIGTERM', () => shutdown(0))
  webProc.on('exit', (code) => shutdown(code ?? 0))
  rustProc.on('exit', (code) => shutdown(code ?? 1))
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
