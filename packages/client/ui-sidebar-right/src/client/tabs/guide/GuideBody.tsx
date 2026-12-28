/**
 * The guide tab's body: a chain host, and the guide it falls back to.
 *
 * The chain is the replacement seam. A product with its own idea of what an
 * empty sidebar should say registers into `sidebar.right.tab.guide`, and its entry
 * takes the whole body; with no entry, or with every entry declining, the guide
 * below renders. The shipped guide is the owner's fallback rather than a chain
 * entry of its own, so there is always exactly one body and the shipped one
 * cannot be outvoted by accident.
 *
 * The shipped guide is a muted compass over the pinned entry capsules every
 * registered type contributed, centred in the body (scrolling from the top when
 * taller than the pane), with no heading, as a browser start page shows its
 * doors without a caption. While at most four
 * capsules are visible, a capsule with a description shows it under the title;
 * a longer list drops every description to stay light. A More card follows
 * while `sidebar.right.tab.guide.actions` has registrations.
 * Picking one opens that type as a page
 * in this tab's place, so the guide is a doorway rather than a page that stays
 * open.
 */
import { useCallback, useState } from 'react'
import {
  Button,
  Ellipsis,
  Kbd,
  KbdGroup,
  Popover,
  PopoverContent,
  PopoverTrigger,
  cn,
} from '@counter/ui/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ReactNode } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  ChainRenderOpts, HookContextOf, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SidebarRightGuideActionsOwnerProps } from '../../contract/slots.ts'
import type { SidebarRightGuideBox } from '../../tab-registry.ts'
import { CompassGlyph, CubeGlyph } from './GuideTitle.tsx'
import { FIXED_GUIDE_KIND, guideEntryId } from './guide-pins.ts'

/** What the guide body needs from its host beyond the framework shares. */
export interface GuideInjected {
  /** The registry's guide entries in `order`; observable, so a type registering later appears. */
  readonly hooks: {
    readonly shortcuts: ObservableSnapshot<readonly ShortcutCatalogEntry[]>
    readonly guideEntries: ObservableSnapshot<readonly SidebarRightGuideBox[]>
    /** Unpinned `kind:id` card ids held in memory until plugin reload. */
    readonly entryPins: ObservableSnapshot<readonly string[]>
    /** Whether `sidebar.right.tab.guide.actions` has registrations. */
    readonly entryActions: ObservableSnapshot<boolean>
  }
  /**
   * Show or unpin one guide card; cards of kind `files` are ignored.
   * @param id - `kind:id` card id.
   * @param pinned - Whether the card shows on the guide.
   */
  readonly setPinned: (id: string, pinned: boolean) => void
}

/** The guide body's composed props: the tab it draws, its chain child, and the entries. */
export type GuideBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsRenderSlots<'sidebar.right.tab.guide' | 'sidebar.right.tab.guide.entry' | 'sidebar.right.tab.guide.actions'>
  & InjectFace<GuideInjected> & PropsLocale<'sidebarRight'>

/** Entry count past which the guide drops the capsules' descriptions to stay light. */
const MAX_DESCRIBED_ENTRIES = 4

function ShortcutKbd({ keys }: { readonly keys: readonly string[] }): ReactNode {
  if (keys.length === 0) return null
  return (
    <KbdGroup className="shrink-0 gap-1" aria-hidden="true">
      {keys.map((key, index) => (
        <Kbd
          key={`${key}-${String(index)}`}
          className="h-5 min-w-5 border border-border/60 bg-transparent px-1.5 font-mono text-[10px] font-normal text-muted-foreground/80 shadow-none"
        >
          {key}
        </Kbd>
      ))}
    </KbdGroup>
  )
}

/** One entry row: the contributing type's glyph and title, and its description while the guide is short. */
function EntryBox({ entry, described, onPick, shortcut }: {
  shortcut: ShortcutCatalogEntry | undefined
  entry: SidebarRightGuideBox
  described: boolean
  onPick: (entry: SidebarRightGuideBox) => void
}): ReactNode {
  const Icon = entry.icon ?? CubeGlyph
  const description = described ? entry.description?.() : undefined
  const handleClick = useCallback((): void => { onPick(entry) }, [onPick, entry])
  return (
    <Button
      type="button"
      variant="ghost"
      data-sidebar-right-guide-entry={entry.kind}
      aria-keyshortcuts={shortcut?.aria}
      className={cn(
        'group h-auto w-full min-w-0 justify-start gap-3.5 rounded-lg border-0 bg-transparent px-3 py-3 text-left font-normal whitespace-normal shadow-none',
        'transition-colors duration-150 hover:bg-foreground/[0.035] focus-visible:ring-2 focus-visible:ring-ring',
      )}
      onClick={handleClick}
    >
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground transition-colors duration-150 group-hover:text-foreground">
        <Icon size={17} className={entry.icon === undefined ? 'opacity-60' : undefined} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[13.5px] font-medium tracking-[-0.01em] leading-snug text-foreground">{entry.title()}</span>
        {description !== undefined && (
          <span className="truncate text-[12px] leading-snug text-muted-foreground/85">{description}</span>
        )}
      </span>
      {shortcut !== undefined && <ShortcutKbd keys={shortcut.keys} />}
    </Button>
  )
}

type GuideMoreMenuProps =
  Omit<SidebarRightGuideActionsOwnerProps, 'onDismiss'>
  & Pick<GuideBodyProps, 'renderSlot'>
  & { readonly label: string }

/** The guide's More card; its menu rows come from `sidebar.right.tab.guide.actions` and span at least the card width. */
function GuideMoreMenu({ label, entries, onOpen, onPinnedChange, renderSlot }: GuideMoreMenuProps): ReactNode {
  const [open, setOpen] = useState(false)
  const onDismiss = useCallback((): void => { setOpen(false) }, [])
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          className={cn(
            'mt-1 h-auto w-full min-w-0 justify-start gap-3.5 rounded-lg border-0 bg-transparent px-3 py-2.5 text-left font-normal shadow-none',
            'text-muted-foreground/80 transition-colors duration-150 hover:bg-foreground/[0.03] hover:text-foreground',
            open && 'bg-foreground/[0.04] text-foreground',
          )}
        >
          <span className="flex size-5 shrink-0 items-center justify-center">
            <Ellipsis className="size-4" aria-hidden="true" />
          </span>
          <span className="truncate text-[12.5px] font-normal">{label}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        className="counter-ui-root w-[260px] rounded-xl border-border/80 bg-popover p-1.5 shadow-md"
      >
        {renderSlot('sidebar.right.tab.guide.actions', { entries, onOpen, onPinnedChange, onDismiss })}
      </PopoverContent>
    </Popover>
  )
}

/** The shipped guide: the tab's own compass over the doors out of the column. */
function ShippedGuide({ children }: { children: ReactNode }): ReactNode {
  return (
    <div
      className="counter-ui-root flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-8 py-10"
      data-sidebar-right-guide
    >
      <div className="flex w-full max-w-[360px] flex-col">
        <div className="mb-6 flex items-center justify-center text-muted-foreground/25" aria-hidden="true">
          <CompassGlyph size={40} />
        </div>
        <div className="flex w-full flex-col divide-y divide-border/45 border-t border-border/45">
          {children}
        </div>
      </div>
    </div>
  )
}

/** The guide tab's body, replaceable through its chain child. */
export function GuideBody({
  useTabInfo, useGuideEntries, renderSlot, renderSlotChain, useShortcuts, useEntryPins, useEntryActions, setPinned, t,
}: GuideBodyProps): ReactNode {
  const shortcuts = useShortcuts(entries => entries)
  const { tab } = useTabInfo()
  const entries = useGuideEntries(entries => entries)
  const unpinned = useEntryPins(ids => ids)
  const hasEntryActions = useEntryActions(registered => registered)
  // A new page replaces the guide; a page already in its pane is revealed, and the guide then closes itself.
  const open = useCallback((kind: string): void => {
    tab.actions.openTab(kind, { replaceTab: true })
    tab.actions.close()
  }, [tab.actions])
  const pickEntry = useCallback((selected: SidebarRightGuideBox) => { open(selected.kind) }, [open])
  const openEntry = useCallback((id: string) => {
    const entry = entries.find(candidate => guideEntryId(candidate) === id)
    if (entry !== undefined) open(entry.kind)
  }, [entries, open])
  const visibleEntries = entries.filter(entry => entry.kind === FIXED_GUIDE_KIND || !unpinned.includes(guideEntryId(entry)))
  const options = {
    hookContext: useTabInfo,
    fallback: (
      <ShippedGuide>{visibleEntries.map((entry) => {
        const described = visibleEntries.length <= MAX_DESCRIBED_ENTRIES
        const description = described ? entry.description?.() : undefined
        return <div key={JSON.stringify([entry.providerId, entry.id])} className="w-full py-0.5">
          {renderSlot('sidebar.right.tab.guide.entry', {
            entryId: entry.id, kind: entry.kind, title: entry.title(),
            ...description === undefined ? {} : { description },
          }, {
            entryKey: entry.providerId, hookContext: useTabInfo,
            fallback: <EntryBox entry={entry} described={described} shortcut={shortcuts.find(shortcut => shortcut.id === entry.commandId)}
              onPick={pickEntry} />,
          })}
        </div>
      })}
      {hasEntryActions && (
        <GuideMoreMenu
          label={t('tab.guide.more')}
          entries={entries.filter(entry => entry.kind !== FIXED_GUIDE_KIND)
            .map(entry => ({ id: guideEntryId(entry), label: entry.title(), pinned: !unpinned.includes(guideEntryId(entry)) }))}
          onOpen={openEntry}
          onPinnedChange={setPinned}
          renderSlot={renderSlot}
        />
      )}
      </ShippedGuide>
    ),
  } satisfies ChainRenderOpts & { hookContext: HookContextOf<'sidebar.right.tab.guide'> }
  return renderSlotChain('sidebar.right.tab.guide', {}, options)
}
