/**
 * Zero-LLM passive Timeline bootstrapper for Counter v3.
 * - On main `agent/status === 'idle'`, quietly seeds the initial L1/L2 feature index
 *   once when an existing repository has zero recorded features yet (zero LLM calls).
 * - Ephemeral `todo_write` checklists and uncommitted Git diffs are NOT auto-spammed
 *   into Timeline; long-term plans and semantic architecture chains are written explicitly
 *   via `project_apply_change` (`create_task`, `update_task_plan`, `record_architecture`).
 * @module @deepseek-ai/dsh-web-app/counter-timeline-autosync
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CounterProjectStore, TaskStatus } from '@counter/project'
import { seedInitialFeatureIndexIfEmpty } from './counter-feature-indexer.ts'

interface TodoPayloadItem {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

const TODO_STATUS_TO_TASK: Readonly<Partial<Record<TodoPayloadItem['status'], TaskStatus>>> = {
  pending: 'ready',
  in_progress: 'running',
  completed: 'done',
}

function deterministicTodoTaskId(projectId: string, content: string): string {
  const hash = createHash('sha256')
    .update(`${projectId}:${content.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 8)
  return `todo-${hash}`
}

/**
 * Synchronize one `todo/write` list into the project's SQLite Timeline task store idempotently.
 * @param store - Counter project SQLite store.
 * @param projectId - Project owning the session.
 * @param todos - Complete `todo_write` list payload.
 * @returns Number of tasks created or updated.
 */
export function syncTodosToTimeline(
  store: CounterProjectStore,
  projectId: string,
  todos: readonly TodoPayloadItem[],
): number {
  let changes = 0
  for (const item of todos) {
    const title = item.content.trim()
    if (title === '') continue
    const targetStatus = TODO_STATUS_TO_TASK[item.status]
    if (targetStatus === undefined) continue
    const taskId = deterministicTodoTaskId(projectId, title)
    const existing = store.getTask(projectId, taskId)
    if (existing === undefined) {
      store.createTask({
        id: taskId,
        projectId,
        parentId: null,
        dependsOn: [],
        title,
        goal: title,
        acceptance: [],
        writeScope: [],
        phase: 'Core',
        requestId: `todo-create:${taskId}`,
        actor: 'main',
        sourceRef: 'todo_write',
      })
      if (targetStatus !== 'ready') {
        const created = store.getTask(projectId, taskId)
        if (created !== undefined) {
          store.updateTaskStatus({
            projectId,
            taskId,
            expectedRevision: created.revision,
            status: targetStatus,
            needsReview: false,
            requestId: `todo-init-status:${taskId}:${targetStatus}`,
            actor: 'main',
            sourceRef: 'todo_write',
          })
        }
      }
      changes += 1
      continue
    }
    if (existing.status !== targetStatus) {
      store.updateTaskStatus({
        projectId,
        taskId,
        expectedRevision: existing.revision,
        status: targetStatus,
        needsReview: false,
        requestId: `todo-status:${taskId}:${targetStatus}:${randomUUID().slice(0, 6)}`,
        actor: 'main',
        sourceRef: 'todo_write',
      })
      changes += 1
    }
  }
  return changes
}

/**
 * Register zero-LLM passive initial architecture seeder (only populates when empty).
 * @param ctx - Cordis host context.
 * @param store - Project SQLite store.
 * @param onFlowChanged - SSE UI refresh callback.
 */
export function registerCounterTimelineAutoSync(
  ctx: Context,
  store: CounterProjectStore,
  onFlowChanged: (reason: string) => void,
): void {
  const seededProjects = new Set<string>()

  ctx.inject(['agents'], (agentCtx) => {
    agentCtx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle' || agent.session.header.origin === 'subagent') return
      const cwd = agent.session.header.cwd?.trim()
      if (cwd === undefined || cwd === '') return
      try {
        const project = store.ensureProjectByRoot(cwd, '', agent.session.id)
        if (seededProjects.has(project.id)) return
        seededProjects.add(project.id)
        const seeded = seedInitialFeatureIndexIfEmpty(store, project.id, project.root)
        if (seeded > 0) onFlowChanged('timeline_arch_sync')
      } catch {
        // Non-fatal background bootstrap.
      }
    })
  })
}
