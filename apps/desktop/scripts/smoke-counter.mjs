/** Launch only the local unsigned app, using a fresh profile and a loopback-only inspector. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths, unpackedDesktopPaths } from './desktop-build-paths.mjs'

const { executable } = unpackedDesktopPaths(resolveDesktopTargetBuildPaths().unsignedArtifacts, resolveDesktopBuildTarget())
assert.ok(existsSync(executable), 'Build the unsigned Counter app first')
const home = mkdtempSync(join(tmpdir(), 'counter smoke-'))
const portFile = join(home, 'desktop-data', 'DevToolsActivePort')
const database = join(home, 'runtime', 'counter.db')

async function ready() {
  if (!existsSync(portFile)) return false
  const port = Number(readFileSync(portFile, 'utf8').split('\n')[0])
  if (!port) return false
  const targets = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) }).then(r => r.json())
  for (const target of targets) {
    if (target.type !== 'page') continue
    const url = new URL(target.webSocketDebuggerUrl)
    assert.equal(url.hostname, '127.0.0.1')
    const socket = new WebSocket(url)
    try {
      const signal = AbortSignal.timeout(3000)
      await once(socket, 'open', { signal })
      const expression = '["Timeline", "Flow"].every(s => document.body?.innerText.includes(s)) && !!document.querySelector("[contenteditable=true]")'
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression } }))
      const [event] = await once(socket, 'message', { signal })
      if (JSON.parse(event.data).result?.result?.value === true) return true
    } finally { socket.close() }
  }
  return false
}

async function launch() {
  rmSync(portFile, { force: true })
  const child = spawn(executable, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'], {
    env: { ...process.env, COUNTER_HOME: home }, stdio: 'ignore',
  })
  const closed = once(child, 'exit')
  try {
    const until = Date.now() + 60000
    while (Date.now() < until) {
      assert.ok(child.exitCode === null && child.signalCode === null, 'Counter exited before rendering')
      if (await ready() && existsSync(database)) return
      await delay(400)
    }
    throw new Error('Workspace, Timeline, Flow or editor did not load')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
    try { await closed } finally { clearTimeout(timer) }
    assert.notEqual(child.signalCode, 'SIGKILL', 'Counter did not stop in time')
  }
}

try {
  await launch()
  const db = new DatabaseSync(database)
  let projects
  try {
    projects = db.prepare('SELECT id, root FROM projects ORDER BY id').all()
    assert.ok(projects.length > 0)
    // Simulate an additive legacy schema in this temporary profile only.
    db.exec(`INSERT INTO schema_meta VALUES (17,'model-usage-daily','test'),(18,'multi-folder-workspaces','test');
      ALTER TABLE projects ADD COLUMN workspace_id TEXT;
      UPDATE projects SET workspace_id = 'preserve';
      CREATE TABLE model_usage_daily(calls INTEGER);
      INSERT INTO model_usage_daily VALUES(42)`)
  } finally { db.close() }
  await launch()
  const reopened = new DatabaseSync(database)
  try {
    assert.deepEqual(reopened.prepare('SELECT id, root FROM projects ORDER BY id').all(), projects)
    assert.equal(reopened.prepare('SELECT workspace_id FROM projects').get().workspace_id, 'preserve')
    assert.equal(reopened.prepare('SELECT calls FROM model_usage_daily').get().calls, 42)
    assert.equal(reopened.prepare('SELECT MAX(version) AS v FROM schema_meta').get().v, 18)
    assert.equal(reopened.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    console.log('Counter clean launch, editor, restart and forward-compatible data passed')
  } finally { reopened.close() }
} finally { rmSync(home, { recursive: true, force: true }) }
