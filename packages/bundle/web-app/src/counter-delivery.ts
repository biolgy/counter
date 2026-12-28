/** Project-local evidence collected independently of the specialist's final message. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

const execute = promisify(execFile)
async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execute('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, timeout: 12_000, maxBuffer: 4 * 1024 * 1024,
  })
  return stdout
}

interface Baseline {
  head: string
  dirty: Map<string, string>
}

async function fingerprint(root: string, file: string): Promise<string> {
  const path = join(root, file)
  try {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) return 'link:' + await readlink(path)
    if (!stat.isFile() || stat.size > 8_388_608) throw new Error('Unsupported file in delivery')
    return String(stat.mode) + ':' + createHash('sha256').update(await readFile(path)).digest('hex')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'deleted'
    throw error
  }
}

/**
 * Capture tracked and untracked dirt without staging or resetting the user's checkout.
 * @param root - Project or isolated worktree root.
 * @returns A comparison baseline, or undefined if attribution cannot be established.
 */
export async function deliveryBaseline(root: string): Promise<Baseline | undefined> {
  try {
    const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim()
    const tracked = await git(root, ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', head, '--', '.'])
    const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'])
    const names = (tracked + untracked).split('\0').filter(Boolean)
    if (names.length > 512 || names.some(name => name.includes('\ufffd'))) return undefined
    const dirty = new Map<string, string>()
    for (const name of names) dirty.set(name, await fingerprint(root, name))
    return { head, dirty }
  } catch {
    return undefined
  }
}

interface Check {
  command: string
  exitCode: number | null
  callId: string
}

function redact(text: string): string {
  return text.replace(/(?:bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*)[^\s]+/giu, '[redacted]')
}

/**
 * Observe Host events for the exact bound child only. Never parse verification claims as commands.
 * @param ctx - Host lifecycle context.
 * @param child - Current child id bound before its first tool call.
 * @returns Bounded command receipts and a release hook.
 */
export function observeChecks(
  ctx: Context, child: () => string | undefined,
): { checks: Check[]; release: () => void; record: (item: Check) => void } {
  const record = (item: Check): void => {
    checks.push({ ...item, command: redact(item.command.slice(0, 500)) })
    if (checks.length > 32) checks.shift()
  }
  const calls = new Map<string, string>()
  const checks: Check[] = []
  const release = ctx.on('session/event', (session, event: SessionEvent) => {
    if (session.id !== child()) return
    if (event.type === 'tool/call' && ['bash', 'pwsh'].includes(event.data.name)) {
      try {
        const args = JSON.parse(event.data.arguments) as { command?: unknown; background?: unknown }
        if (typeof args.command === 'string' && !args.background) calls.set(event.data.callId, redact(args.command.slice(0, 500)))
      } catch { /* Invalid tool arguments cannot establish evidence. */ }
    }
    if (event.type !== 'tool/result') return
    const message = event.data.message
    const callId = message.source.callId
    const command = calls.get(callId)
    if (command === undefined) return
    calls.delete(callId)
    const text = message.content.map(block => block.type === 'text' ? block.text : '').join('')
    const code = /(?:^|\n)\[exit code: (-?\d+)\](?:\n|$)/u.exec(text)?.[1]
    const interrupted = /\[(?:timed out|killed by signal|still running|stopped|exit code: null)/iu.test(text)
    const exitCode = interrupted || message.isError ? null : Number(code ?? 0)
    record({ command, exitCode, callId })
  }, { global: true })
  return { checks, release, record }
}

/** Immutable receipt stored in the existing attempt result envelope. */
export interface Delivery {
  readonly version: 1
  readonly fingerprints: readonly [string, string][]
  readonly kind: string
  readonly risks: readonly string[]
  readonly acceptance: readonly string[]
  readonly base: string | null
  readonly declaredChangedFiles: string[]
  readonly actualChangedFiles: string[]
  readonly outOfScopeFiles: string[]
  readonly checks: readonly Check[]
  readonly issues: string[]
  readonly report: string
  readonly diff: string
  readonly missingExpectedDiff: boolean
}

function normalizeDeclaredPath(raw: string, root: string): string | undefined {
  let value = raw.trim()
  if (value === '') return undefined
  // Unwrap Markdown links such as `[label](</abs/path.ts#L12>)` or `[label](src/a.ts)`.
  const mdLink = /^\[[^\]]*\]\(\s*<?([^>)\s]+)>?\s*\)$/u.exec(value)
  if (mdLink?.[1] !== undefined) value = mdLink[1]
  // Strip wrapping backticks, quotes, or angle brackets.
  value = value.replace(/^[`'"<]+|[`'">]+$/gu, '').trim()
  // Strip trailing parenthetical notes like `tests/core.test.js (package.json unchanged)`.
  value = value.replace(/\s*[（(][^()（）]*[)）]\s*$/u, '').trim()
  // Drop line/fragment anchors (e.g. `#L12` or `:12:4`).
  value = value.replace(/#L?\d+(?:[-–]L?\d+)?$/iu, '').replace(/:\d+(?::\d+)?$/u, '')
  value = value.replaceAll('\\', '/')
  const normalizedRoot = root.replaceAll('\\', '/').replace(/\/+$/u, '')
  const privateRoot = normalizedRoot.startsWith('/private/') ? normalizedRoot : `/private${normalizedRoot}`
  if (normalizedRoot !== '' && value.startsWith(normalizedRoot + '/')) {
    value = value.slice(normalizedRoot.length + 1)
  } else if (normalizedRoot !== '' && value.startsWith(privateRoot + '/')) {
    value = value.slice(privateRoot.length + 1)
  }
  value = value.replace(/^\.\//u, '')
  if (value === '' || value === '.' || value.startsWith('../') || /^[ab]\//u.test(value)) return undefined
  return value
}

/**
 * Compare independently collected evidence with the scoped request.
 * @param input - Bound attempt, workspace and its own Host receipts.
 * @returns A versioned delivery for review. Missing evidence is explicit.
 */
export async function collectDelivery(input: {
  root: string
  before: Baseline | undefined
  scope: readonly string[]
  report: string
  checks: readonly Check[]
  expectsChanges: boolean
  concurrent?: boolean
  requireVerification?: boolean
  kind?: string | undefined
  acceptance?: readonly string[]
  prior?: Delivery | undefined
  followUp?: boolean
  designReady?: boolean
}): Promise<Delivery> {
  const { root, before, scope, checks, expectsChanges } = input
  const report = redact(input.report.slice(0, 12_000))
  const kind = input.kind ?? (expectsChanges ? 'code' : 'answer')
  const claims = (name: string): string[] => {
    const line = report.split('\n').find(item => item.startsWith(name + ':'))
    return line?.slice(name.length + 1).split(',').map(item => item.trim()).filter(Boolean).slice(0, 100) ?? []
  }
  const files = [...new Set(
    claims('Files')
      .map(item => normalizeDeclaredPath(item, root))
      .filter((item): item is string => item !== undefined),
  )]
  const risks = claims('Risks')
  const scrapedFiles = expectsChanges
    ? [...new Set(
      (report.match(/(?:[\w.-]+\/)+[\w.-]+\.[\w-]+/gu) ?? [])
        .map(item => normalizeDeclaredPath(item, root))
        .filter((item): item is string => item !== undefined),
    )].slice(0, 100)
    : []
  const declaredChangedFiles = files.length ? files : scrapedFiles
  const issues: string[] = []
  const after = before && await deliveryBaseline(root)
  const actualChangedFiles: string[] = []
  let diff = ''
  const prior = new Map(input.prior?.fingerprints ?? [])
  const owned = (file: string): boolean => !!before && input.prior?.base === before.head
    && prior.has(file) && prior.get(file) === before.dirty.get(file)
    && !input.prior.issues.some(issue => ['preexisting_edits', 'shared_checkout', 'out_of_scope'].includes(issue))
  if (input.followUp && prior.size && [...prior.keys()].some(file => !owned(file))) issues.push('stale_changes')
  if (!input.followUp && kind === 'design' && !input.designReady) issues.push('missing_design')
  if (!input.followUp && kind === 'investigation' && !declaredChangedFiles.length && !/https?:\/\//u.test(report)) issues.push('missing_source')
  const gitHeadMoved = kind === 'git' && before !== undefined && after !== undefined && before.head !== after.head
  if (!input.followUp && kind === 'git') {
    const ref = /\b[0-9a-f]{7,40}\b|refs\/(?:heads|tags)\/[\w./-]+/iu.exec(report)?.[0]
    const hasValidRef = ref !== undefined
      && Boolean(await git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).catch(() => ''))
    if (!gitHeadMoved && !hasValidRef) issues.push('missing_ref')
  }

  const prefixes = scope.map(path => path.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, ''))
  if (gitHeadMoved && before && after) {
    try {
      const committed = await git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', `${before.head}..${after.head}`])
      for (const name of committed.split('\0').filter(Boolean)) actualChangedFiles.push(name)
    } catch {
      // Fallback gracefully when diff-tree cannot inspect the commit range.
    }
  } else if (before && after && before.head === after.head) {
    for (const name of new Set([...before.dirty.keys(), ...after.dirty.keys()])) {
      if (before.dirty.get(name) !== after.dirty.get(name)) actualChangedFiles.push(name)
    }
    const isInScope = (file: string): boolean =>
      prefixes.some(prefix => prefix === '.' || file === prefix || file.startsWith(prefix + '/'))
    if (actualChangedFiles.some(file => before.dirty.has(file) && !owned(file) && !isInScope(file))) {
      issues.push('preexisting_edits')
    }
    if (actualChangedFiles.length && input.concurrent) issues.push('shared_checkout')
  } else if (expectsChanges || input.requireVerification || (before && (kind !== 'git' || input.followUp))) {
    issues.push('baseline_unavailable')
  }
  const outOfScopeFiles = prefixes.length > 0 && actualChangedFiles.length > 0
    ? actualChangedFiles.filter(file =>
      !prefixes.some(prefix => prefix === '.' || file === prefix || file.startsWith(prefix + '/')))
    : []
  if (outOfScopeFiles.length) issues.push('out_of_scope')
  const missingExpectedDiff = kind !== 'git' && expectsChanges && actualChangedFiles.length === 0
  if (missingExpectedDiff) issues.push('missing_diff')
  if (kind !== 'git' && expectsChanges && before && after && files.some(file => !actualChangedFiles.includes(file))) {
    issues.push('unconfirmed_claim')
  }
  if (!report.trim()) issues.push('missing_report')
  const verificationKey = (check: Check): string | undefined => {
    const raw = check.command.trim()
    if (raw === '' || raw.length >= 500 || /[\n`]/u.test(raw)) return undefined
    // Reject unsafe pipes unless the command succeeded under `set -o pipefail` (never mask failing exit codes).
    if (/\|/u.test(raw) && !(check.exitCode === 0 && /\bset\s+-o\s+pipefail\b/u.test(raw))) return undefined
    if (/[<>]/u.test(raw.replaceAll('2>&1', '').replaceAll('1>&2', ''))) return undefined
    // Strip safe trailing echo / exit-code capture suffix only when recorded exitCode is 0.
    let normalized = raw.replaceAll('2>&1', '').trim()
    if (check.exitCode === 0) {
      normalized = normalized.replace(/;\s*(?:code=\$\?;?\s*)?echo\b[^;]*$/iu, '').trim()
    }
    if (/;/u.test(normalized)) return undefined
    // Split `&&` chains and allow safe leading `cd <root>` or env prefix segments.
    const segments = normalized.split(/\s*&&\s*/u).map(s => s.trim()).filter(Boolean)
    if (segments.length === 0) return undefined
    const withoutSingleAmp = normalized.replace(/\s*&&\s*/gu, '')
    if (/&/u.test(withoutSingleAmp)) return undefined
    const checkRe = /^(?:test|pytest|unittest|vitest|jest|eslint|oxlint|lint|build|typecheck|tsc|check|clippy)(?:[:\s]|$)/u
    for (const seg of segments) {
      const stripped = seg
        .replace(/^(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)|export\s+\w+=[^ ]+|set\s+-o\s+pipefail)\s*$/iu, '')
        .replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/u, '')
        .trim()
      if (stripped === '') continue
      const tool = stripped.replace(/^(?:(?:pnpm|npm|yarn|bun|npx)(?: run| exec)? |python3? -m |cargo |go |dotnet |uv run )/u, '')
      const isNodeTest = /^node\s+(?:--test\b|[^\n]*\.test\.[cm]?[jt]s\b)/u.test(stripped)
      const isStandardCheck = checkRe.test(tool) && !/^test(?:\s|$)/u.test(stripped)
      if ((isNodeTest || isStandardCheck) && !/--(?:help|version)/u.test(stripped)) {
        return stripped
      }
    }
    return undefined
  }
  const verification = checks
    .map(check => ({ check, key: verificationKey(check) }))
    .filter((entry): entry is { check: Check; key: string } => entry.key !== undefined)
  if ((kind !== 'git' && expectsChanges || input.requireVerification || (kind === 'test' && !input.followUp)) && verification.length === 0) {
    issues.push('missing_verification')
  }
  const latestChecks = new Map(verification.map(({ key, check }) => [key, check.exitCode]))
  if ([...latestChecks.values()].some(code => code !== 0)) issues.push('verification_failed')
  const safe = actualChangedFiles.filter(file => !outOfScopeFiles.includes(file) && (!before?.dirty.has(file) || owned(file))
    && !/(?:^|\/)(?:\.|credentials|secrets)|\.(?:pem|key|p12)$/iu.test(file))
  if (before && safe.length) {
    try {
      diff = redact((await git(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--relative',
        '--no-renames', '--unified=2', before.head, '--', ...safe])).slice(0, 24_000))
      for (const file of safe) {
        if (diff.length >= 24_000) break
        const digest = after?.dirty.get(file)
        if (!digest || digest === 'deleted' || digest.startsWith('link:') || diff.includes(' b/' + file + '\n')) continue
        const stat = await lstat(join(root, file))
        if (!stat.isFile() || stat.size > 24_000) continue
        const body = await readFile(join(root, file))
        if (body.includes(0) || !digest.endsWith(createHash('sha256').update(body).digest('hex'))) continue
        diff = (diff + '\n+++ ' + file + '\n' + redact(body.toString())).slice(0, 24_000)
      }
    } catch { issues.push('diff_unavailable') }
  }
  const fingerprints: [string, string][] = actualChangedFiles.map(file => [file, after?.dirty.get(file) ?? 'clean'])
  return { version: 1, fingerprints, risks, kind, acceptance: input.acceptance ?? [], base: before?.head ?? null,
    declaredChangedFiles, actualChangedFiles, outOfScopeFiles,
    checks, issues, report, diff, missingExpectedDiff }
}

/**
 * Verify that a code receipt still describes the checkout immediately before acceptance.
 * @param root - Authorized project root.
 * @param delivery - Immutable delivery captured by the Host.
 * @returns True for unchanged files or legacy/non-code receipts without file evidence.
 */
export async function deliveryMatches(root: string, delivery?: Delivery): Promise<boolean> {
  if (!delivery?.fingerprints.length) return true
  const current = await deliveryBaseline(root)
  if (!current) return false
  if (current.head === delivery.base) {
    return delivery.fingerprints.every(([file, digest]) => (current.dirty.get(file) ?? 'clean') === digest)
  }
  // Allow forward commits (e.g. `git` role committed the delivered files before `review_task`)
  // as long as the delivery base is an ancestor of HEAD and every file on disk matches its digest.
  if (delivery.base === null) return false
  const isAncestor = await git(root, ['merge-base', '--is-ancestor', delivery.base, current.head])
    .then(() => true, () => false)
  if (!isAncestor) return false
  for (const [file, digest] of delivery.fingerprints) {
    if (digest === 'clean') {
      if (current.dirty.has(file)) return false
      continue
    }
    const liveDigest = current.dirty.get(file) ?? await fingerprint(root, file).catch(() => undefined)
    if (liveDigest !== digest) return false
  }
  return true
}
