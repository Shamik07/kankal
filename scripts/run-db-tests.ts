import { spawnSync } from 'node:child_process'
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

export function isDisposableTestDbUrl(dbUrl: string): boolean {
  try {
    const parsed = new URL(dbUrl)
    const dbName = parsed.pathname.replace(/^\/+/, '')
    return /^kankal_test_[a-z0-9_]+$/.test(dbName)
  } catch {
    return false
  }
}

async function ensureManagedCluster(): Promise<{
  password: string
  startedByUs: boolean
}> {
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
      throw new Error('Failed to initialize managed .dev/postgres cluster')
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
      throw new Error('Failed to start managed .dev/postgres cluster')
    }
  }

  return { password, startedByUs: !running }
}

function runPsql(password: string, database: string, sql: string): void {
  const res = spawnSync(
    'psql',
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(LOCAL_PG_PORT),
      '-U',
      'kankal',
      '-d',
      database,
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { env: { ...process.env, PGPASSWORD: password }, encoding: 'utf8' },
  )
  if (res.status !== 0) {
    throw new Error(`psql failed (${database}): ${res.stderr || res.stdout}`)
  }
}

function runGoMigrations(password: string, dbName: string): void {
  const migrationFile = path.join(ROOT, 'go', 'migrations', '00001_create_items.sql')
  if (!existsSync(migrationFile)) return
  const raw = readFileSync(migrationFile, 'utf8')
  const upSection = raw.split('-- +goose Down')[0] ?? raw
  const res = spawnSync(
    'psql',
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(LOCAL_PG_PORT),
      '-U',
      'kankal',
      '-d',
      dbName,
      '-v',
      'ON_ERROR_STOP=1',
    ],
    {
      env: { ...process.env, PGPASSWORD: password },
      input: upSection,
      encoding: 'utf8',
    },
  )
  if (res.status !== 0) {
    throw new Error(`Go migration failed on ${dbName}: ${res.stderr || res.stdout}`)
  }
}

async function main() {
  const externalUrl = process.env.KANKAL_TEST_DATABASE_URL
  if (externalUrl && !isDisposableTestDbUrl(externalUrl)) {
    throw new Error(
      'Refusing to run DB integration tests against KANKAL_TEST_DATABASE_URL without a kankal_test_* database name.',
    )
  }

  const suffix = `${process.pid}_${randomBytes(4).toString('hex')}`
  const rustDb = `kankal_test_rust_${suffix}`
  const goDb = `kankal_test_go_${suffix}`
  const { password, startedByUs } = await ensureManagedCluster()

  const cleanup = () => {
    for (const db of [rustDb, goDb]) {
      try {
        runPsql(password, 'postgres', `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`)
      } catch {
        // Best-effort cleanup; cluster may already be stopping.
      }
    }
    if (startedByUs) {
      spawnSync('pg_ctl', ['-D', PG_DIR, 'stop', '-m', 'fast'], { stdio: 'ignore' })
    }
  }

  try {
    if (existsSync(path.join(ROOT, 'rust'))) {
      runPsql(password, 'postgres', `CREATE DATABASE "${rustDb}"`)
      const rustUrl = `postgres://kankal:${password}@127.0.0.1:${LOCAL_PG_PORT}/${rustDb}`
      console.log(`Running Rust workspace integration tests against disposable DB ${rustDb}...`)
      const rustRes = spawnSync(
        'cargo',
        ['test', '--locked', '--test', 'workspace_journey', '--', '--ignored'],
        {
          cwd: path.join(ROOT, 'rust'),
          env: {
            ...process.env,
            KANKAL_TEST_DATABASE_URL: rustUrl,
            CARGO_INCREMENTAL: '0',
            CARGO_PROFILE_DEV_DEBUG: '0',
            CARGO_PROFILE_TEST_DEBUG: '0',
          },
          stdio: 'inherit',
        },
      )
      if (rustRes.status !== 0) {
        throw new Error('Rust workspace integration tests failed')
      }
    }

    if (existsSync(path.join(ROOT, 'go'))) {
      runPsql(password, 'postgres', `CREATE DATABASE "${goDb}"`)
      runGoMigrations(password, goDb)
      const goUrl = `postgres://kankal:${password}@127.0.0.1:${LOCAL_PG_PORT}/${goDb}`
      console.log(`Running Go Postgres integration tests against disposable DB ${goDb}...`)
      const goRes = spawnSync(
        'go',
        ['test', '-race', '-count=1', '-run', 'TestPostgres', './...'],
        {
          cwd: path.join(ROOT, 'go'),
          env: { ...process.env, KANKAL_TEST_DATABASE_URL: goUrl },
          stdio: 'inherit',
        },
      )
      if (goRes.status !== 0) {
        throw new Error('Go Postgres integration tests failed')
      }
    }
  } finally {
    cleanup()
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
