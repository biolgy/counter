/**
 * Zero-LLM deterministic project handoff digest builder for Counter v3.
 * Produces a compact (`<= 1,500 tokens`) Markdown snapshot of phase, tasks,
 * confirmed rules, and recent Git changes, persisted in SQLite `project_handoffs`.
 * Used for cross-CLI handoff fallback and cold-start continuity without extra LLM cost.
 * @module @deepseek-ai/dsh-web-app/counter-handoff
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { estimateContextTokens, type CounterProjectStore, type ProjectHandoffRecord } from '@counter/project'
import { resolveDynamicContextPack } from './counter-context-pack.ts'

const execFileAsync = promisify(execFile)

/** Hard upper bound (in estimated tokens) for a deterministic project handoff digest. */
export const MAX_HANDOFF_TOKENS = 1_500

/** Conservative character budget roughly matching {@link MAX_HANDOFF_TOKENS}. */
const MAX_HANDOFF_CHARS = 5_200

async function readGitDigest(projectRoot: string): Promise<{ readonly commits: readonly string[]; readonly dirty: readonly string[] }> {
  try {
    const [logRes, statusRes] = await Promise.all([
      execFileAsync('git', ['log', '-n', '3', '--oneline'], {
        cwd: projectRoot,
        timeout: 4_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['status', '--short', '--untracked-files=normal'], {
        cwd: projectRoot,
        timeout: 4_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }).catch(() => ({ stdout: '' })),
    ])
    const commits = logRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean).slice(0, 3)
    const dirty = statusRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean).slice(0, 12)
    return { commits, dirty }
  } catch {
    return { commits: [], dirty: [] }
  }
}

/**
 * Rebuild and persist the project's deterministic handoff digest (`<= 1,500 tokens`).
 * @param store - Project SQLite store.
 * @param projectId - Target project identifier.
 * @returns Newly persisted {@link ProjectHandoffRecord}.
 */
export async function refreshProjectHandoff(
  store: CounterProjectStore,
  projectId: string,
): Promise<ProjectHandoffRecord> {
  const snap = store.getTimelineSnapshot(projectId)
  const git = await readGitDigest(snap.project.root)

  const pack = resolveDynamicContextPack(store, { projectId, softBudgetTokens: 600 })
  const rules = pack.hardItems
    .filter(item => item.kind === 'hard-constraint')
    .slice(0, 8)
    .map(item => `- [${item.id}@v${String(item.version)}] ${item.title}: ${item.text.replace(/\s+/gu, ' ').trim().slice(0, 160)}`)

  const done = snap.tasks
    .filter(n => n.task.status === 'done')
    .slice(-6)
    .map(n => `- [x] ${n.task.title}`)
  const active = snap.tasks
    .filter(n => n.task.status !== 'done' && n.task.status !== 'cancelled')
    .slice(0, 8)
    .map(n => `- [ ] (${n.task.status}) ${n.task.title}`)

  const sections: string[] = [
    `## Project Handoff (${snap.project.root.split(/[\\/]/u).filter(Boolean).at(-1) ?? snap.project.id})`,
    `- Phase: ${snap.currentPhase} · Tasks: ${String(snap.stats.doneTasks)}/${String(snap.stats.totalTasks)} done`,
  ]
  if (snap.planSummary.trim() !== '') {
    sections.push(`- Plan: ${snap.planSummary.replace(/\s+/gu, ' ').trim().slice(0, 300)}`)
  }
  if (rules.length > 0) {
    sections.push('', '### Confirmed Rules', ...rules)
  }
  if (active.length > 0) {
    sections.push('', '### Active / Pending Tasks', ...active)
  }
  if (done.length > 0) {
    sections.push('', '### Recently Completed', ...done)
  }
  if (git.commits.length > 0) {
    sections.push('', '### Recent Commits', ...git.commits.map(c => `- ${c}`))
  }
  if (git.dirty.length > 0) {
    sections.push('', '### Uncommitted Files', ...git.dirty.map(d => `- ${d}`))
  }

  let markdown = sections.join('\n')
  if (markdown.length > MAX_HANDOFF_CHARS) {
    markdown = `${markdown.slice(0, MAX_HANDOFF_CHARS - 20).trimEnd()}\n…(truncated)`
  }
  let tokenEstimate = estimateContextTokens(markdown)
  while (tokenEstimate > MAX_HANDOFF_TOKENS && markdown.length > 400) {
    markdown = `${markdown.slice(0, Math.floor(markdown.length * 0.85)).trimEnd()}\n…(truncated)`
    tokenEstimate = estimateContextTokens(markdown)
  }

  return store.upsertProjectHandoff(projectId, markdown, tokenEstimate)
}
