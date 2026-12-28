import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { app, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import type { UpdateSnapshot } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import { DESKTOP_IPC } from '../ipc.ts'
import { endpoint, publicRelease, selectRelease, signedHash, type Candidate } from './releases.ts'
import { stageMac } from './install.ts'

const interval = 12 * 60 * 60 * 1000
async function small(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body) throw new Error(`GitHub HTTP ${response.status}`)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error('Unexpected metadata size')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function expectedHash(next: Candidate): Promise<string> {
  const load = async (file: string) => small(await fetch(`${publicRelease}/download/v${next.version}/${file}`,
    { signal: AbortSignal.timeout(30000) }), 16384)
  const [data, sig] = await Promise.all([load('SHA256SUMS.txt'), load('SHA256SUMS.txt.sig')])
  return signedHash(data, sig, next.name)
}

async function verifyFile(path: string, next: Candidate, expected: string): Promise<void> {
  const hash = createHash('sha256')
  let total = 0
  for await (const data of createReadStream(path)) {
    total += data.length
    hash.update(data)
  }
  if (total !== next.size || hash.digest('hex') !== expected) throw new Error('Invalid installer checksum')
}

export function installUpdates(assertOwner: (event: IpcMainInvokeEvent) => unknown,
  idle: () => Promise<boolean>, quit: () => void): () => void {
  if (!app.isPackaged || !['darwin', 'win32'].includes(process.platform)) return () => {}
  const dir = join(app.getPath('userData'), 'counter-updates')
  const pref = join(dir, 'preferences.json')
  const current = app.getVersion()
  const state: UpdateSnapshot = { current, phase: 'idle', channel: current.includes('-') ? 'beta' : 'stable',
    automatic: true, checked: 0, progress: 0 }
  let etag = ''
  let candidate: Candidate | undefined
  let busy = false
  const init = (async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      const cached = JSON.parse(await readFile(pref, 'utf8'))
      if (cached.channel === 'beta' || cached.channel === 'stable') state.channel = cached.channel
      state.automatic = cached.automatic !== false
      if (Number.isSafeInteger(cached.checked) && cached.checked <= Date.now()) state.checked = cached.checked
    } catch { /* First run or malformed preferences. */ }
  })()
  const save = async () => {
    await writeFile(pref + '.tmp', JSON.stringify({ automatic: state.automatic, channel: state.channel,
      checked: candidate ? 0 : state.checked }))
    await rename(pref + '.tmp', pref)
  }
  async function check(): Promise<void> {
    state.phase = 'checking'
    const response = await fetch(endpoint, { headers: etag ? { 'If-None-Match': etag } : {}, signal: AbortSignal.timeout(20000) })
    if (response.status !== 304) {
      candidate = selectRelease(JSON.parse((await small(response, 8 * 1024 * 1024)).toString()),
        current, state.channel, process.platform, process.arch)
      etag = response.headers.get('etag') ?? ''
    }
    state.next = candidate
    state.checked = Date.now()
    state.phase = candidate ? 'available' : 'idle'
    await save()
    if (candidate && (await readdir(dir)).includes(candidate.name)) {
      const path = join(dir, candidate.name)
      const hash = await expectedHash(candidate)
      try {
        await verifyFile(path, candidate, hash)
        state.phase = 'ready'
      } catch {
        // A damaged cache entry should never trap the user in a failing check loop.
        await rm(path, { force: true })
      }
    }
  }
  async function download(next: Candidate): Promise<void> {
    state.phase = 'downloading'
    state.progress = 0
    const expected = await expectedHash(next)
    const path = join(dir, next.name)
    const temp = path + '.part'
    try {
      const response = await fetch(`${publicRelease}/download/v${next.version}/${next.name}`, { signal: AbortSignal.timeout(1800000) })
      if (!response.ok || !response.body) throw new Error(`Download HTTP ${response.status}`)
      let total = 0
      const body = response.body
      async function* stream() {
        for await (const data of body) {
          total += data.length
          if (total > next.size) throw new Error('Unexpected installer size')
          state.progress = Math.floor(100 * total / next.size)
          yield data
        }
      }
      await rm(temp, { force: true })
      await pipeline(stream(), createWriteStream(temp, { flags: 'wx', mode: 0o600 }))
      await verifyFile(temp, next, expected)
      await rename(temp, path)
      state.phase = 'ready'
    } finally { await rm(temp, { force: true }) }
  }

  async function install(next: Candidate): Promise<void> {
    state.phase = 'installing'
    const path = join(dir, next.name)
    await verifyFile(path, next, await expectedHash(next))
    const zh = app.getLocale().startsWith('zh')
    const answer = await dialog.showMessageBox({
      type: 'question', message: zh ? '退出 Counter 并安装更新？' : 'Quit Counter and install the update?',
      detail: zh ? '请先保存工作。系统可能要求确认安装。' : 'Save your work first. Your system may ask you to confirm installation.',
      buttons: zh ? ['稍后', '安装'] : ['Later', 'Install'], defaultId: 0, cancelId: 0,
    })
    state.phase = 'ready'
    if (answer.response !== 1) return
    state.phase = 'installing'
    const prepared = process.platform === 'darwin' ? await stageMac(path, next.version, join(dir, 'ok-' + next.version)) : undefined
    if (!await idle().catch(() => false)) {
      await prepared?.discard()
      state.phase = 'ready'
      state.message = zh ? '请等待运行中的任务结束后重试。' : 'Wait for running tasks to finish and try again.'
      return
    }
    app.once('quit', () => {
      if (prepared) prepared.launch()
      else spawn(path, ['--updated'], { detached: true, stdio: 'ignore', cwd: dir }).unref()
    })
    quit()
  }
  async function act(action: unknown): Promise<UpdateSnapshot> {
    await init
    if (busy || action === 'status') return state
    busy = true
    state.message = undefined
    try {
      if (action === 'enable' || action === 'disable') {
        state.automatic = action === 'enable'
        await save()
      } else if (action === 'stable' || action === 'beta') {
        state.channel = action
        etag = ''
        candidate = undefined
        state.next = undefined
        state.checked = 0
        await save()
        await check()
      } else if (action === 'check') await check()
      else if (action === 'download' && candidate) await download(candidate)
      else if (action === 'install' && candidate && state.phase === 'ready') await install(candidate)
      else if (action === 'manual') await shell.openExternal(publicRelease)
    } catch (error) {
      state.message = error instanceof Error ? error.message.slice(0, 240) : 'Update failed'
      state.phase = 'error'
    } finally { busy = false }
    return state
  }
  ipcMain.handle(DESKTOP_IPC.update, (event, action: unknown) => {
    assertOwner(event)
    return act(action)
  })
  const auto = () => {
    if (state.automatic && Date.now() - state.checked >= interval && state.phase !== 'ready') void act('check').catch(() => {})
  }
  const timer = setTimeout(auto, 15000)
  const periodic = setInterval(auto, interval)
  app.on('will-quit', () => { clearTimeout(timer); clearInterval(periodic) })
  return () => {
    void init.then(async () => {
      await writeFile(join(dir, 'ok-' + current), '')
      for (const file of await readdir(dir)) {
        if (file.startsWith(`counter-${current}-`) && /-unsigned\.(exe|zip)$/u.test(file)) {
          await rm(join(dir, file), { force: true, maxRetries: 4, recursive: true })
        }
      }
    }).catch(() => {})
  }
}
