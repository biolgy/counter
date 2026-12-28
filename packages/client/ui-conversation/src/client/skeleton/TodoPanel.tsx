import { useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// The domain's client-namespace pure-type outlet: one import edge delivers
// the `todos` projection-key merge (single source, no consumer-side restated
// declare) and the payload type. Type-only by construction — the outlet is
// free of host value imports, so no host Context merge enters this program.
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo/client'
import {
  ChevronDown,
  CircleCheck,
  CircleDashed,
  ListChecks,
  Progress,
  cn,
} from '@counter/ui/client'
import { NS } from '../locales.ts'

export interface TodoPanelProps {
  /** The session's current plan (empty renders nothing) — selected by the dock adapter. */
  todos: readonly TodoItem[]
  /** The dock entry's locale seat, passed down as a plain prop. */
  t: TodoDockProps['t']
}

/** Local exhaustiveness helper — client packages do not depend on `dsh-llm`. */
/* v8 ignore next 3 -- closed-union backstop; only reached if status is forged */
function assertNever(value: never): never {
  throw new Error(`unreachable todo status: ${String(value)}`)
}

/** Return the localized status announced beside one decorative marker. */
function statusLabel(status: TodoItem['status'], t: TodoPanelProps['t']): string {
  switch (status) {
    case 'completed': return t('todo.status.completed')
    case 'in_progress': return t('todo.status.inProgress')
    case 'pending': return t('todo.status.pending')
    /* v8 ignore next -- closed TodoItem status union */
    default: return assertNever(status)
  }
}

export function TodoPanel({ todos, t }: TodoPanelProps) {
  const [collapsed, setCollapsed] = useState(true)
  if (todos.length === 0) return null

  const done = todos.filter(item => item.status === 'completed').length
  const activeItem = todos.find(item => item.status === 'in_progress')
  const total = todos.length
  const percent = Math.round((done / total) * 100)

  return (
    <section
      data-testid="todo-panel"
      aria-label={t('todo.title')}
      className="counter-ui-root mx-auto flex-none overflow-hidden rounded-xl border border-border/80 bg-card/95 shadow-xs transition-colors duration-150"
      style={{
        width: 'calc(100% - var(--dsh-composer-side-clearance) * 2 - var(--dsh-composer-dock-inset) * 4)',
        maxWidth: 'calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) * 4)',
      }}
    >
      <div className="flex flex-col">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => { setCollapsed(v => !v) }}
          className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors duration-150 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground" aria-hidden>
            <ListChecks className="size-3.5" />
          </span>
          <span className="shrink-0 text-[12.5px] font-medium text-foreground">{t('todo.title')}</span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
            {done}/{total}
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            {collapsed && activeItem !== undefined && (
              <>
                <span className="counter-todo-active-dot size-1.5 shrink-0 rounded-full bg-signal" aria-hidden />
                <span className="truncate text-[12px] text-muted-foreground">{activeItem.content}</span>
              </>
            )}
          </span>
          <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground" aria-hidden>
            <ChevronDown
              className={cn(
                'size-3.5 transition-transform duration-200 motion-reduce:transition-none',
                !collapsed && 'rotate-180',
              )}
            />
          </span>
        </button>

        <div className="px-3.5 pb-1">
          <Progress
            value={percent}
            className="h-[2px] bg-muted/80 [&_[data-slot=progress-indicator]]:bg-foreground/75 [&_[data-slot=progress-indicator]]:transition-transform [&_[data-slot=progress-indicator]]:duration-300 motion-reduce:[&_[data-slot=progress-indicator]]:transition-none"
          />
        </div>

        <div
          data-counter-disclosure-grid=""
          data-disclosure-phase={collapsed ? 'closed' : 'open'}
          aria-hidden={collapsed}
        >
          <div className="counter-disclosure-inner">
            <ul className="relative ml-[21px] flex max-h-52 flex-col gap-1.5 overflow-y-auto border-l border-border/70 py-2 pl-4 pr-3.5">
              {todos.map((item) => {
                const completed = item.status === 'completed'
                const active = item.status === 'in_progress'
                return (
                  <li
                    key={item.content}
                    data-status={item.status}
                    className="relative flex items-start gap-2 text-[12.5px] leading-relaxed transition-opacity duration-200 motion-reduce:transition-none"
                  >
                    <span
                      role="img"
                      aria-label={statusLabel(item.status, t)}
                      className="mt-1 flex size-4 shrink-0 items-center justify-center"
                    >
                      {completed && (
                        <CircleCheck className="size-3.5 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none" />
                      )}
                      {active && (
                        <span className="counter-todo-active-dot size-2 rounded-full bg-signal" />
                      )}
                      {!completed && !active && (
                        <CircleDashed className="size-3.5 text-muted-foreground/60" />
                      )}
                    </span>
                    <span
                      className={cn(
                        'min-w-0 flex-1 break-words transition-colors duration-200 motion-reduce:transition-none',
                        completed && 'text-muted-foreground/80 line-through',
                        active && 'font-medium text-foreground',
                        !completed && !active && 'text-muted-foreground',
                      )}
                    >
                      {item.content}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        </div>
      </div>
    </section>
  )
}

/** Props for the projected todo dock. */
export type TodoDockProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<'conversation'>

/** Renders the current todo projection, or nothing when it is absent. */
export function TodoDock({ useProjection, t }: TodoDockProps) {
  const todos = useProjection('todos')
  return <TodoPanel todos={todos ?? []} t={t} />
}

/** Registers the projected todo dock. */
export const todoDockEntry = {
  name: 'conversation-todo-dock',
  inject: ['slots'],
  apply(ctx: Context): void {
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register({ name: 'conversation.input.dock', id: 'todo', order: 0, locale: NS }, TodoDock))
  },
}
