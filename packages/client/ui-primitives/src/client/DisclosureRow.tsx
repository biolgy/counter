import { memo, type KeyboardEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button, ChevronDown, Collapsible, CollapsibleContent, CollapsibleTrigger } from '@counter/ui/client'
import { TextShimmer } from './TextShimmer.tsx'
import css from './DisclosureRow.module.css'

/** Shared 24px process row: tertiary text and icons, secondary on hover. */
export interface DisclosureRowProps {
  icon: ReactNode
  title: string
  open: boolean
  expandable: boolean
  onToggle: () => void
  /** Animate the complete header while its owning operation is running. */
  running?: boolean | undefined
  /** Makes the title row the disclosure target; with an accessory, it shrinks to its content width. */
  expandOnRowClick?: boolean | undefined
  /** Replaces the collapsed icon with a chevron while the row is hovered. */
  previewChevron?: boolean | undefined
  /** Keeps `collapsedContent` inline while open. */
  keepContentWhenOpen?: boolean | undefined
  collapsedContent?: ReactNode
  /** Independent action beside the title, outside the disclosure target and shimmer. */
  headerAccessory?: ReactNode
  children?: ReactNode
  className?: string | undefined
  rowClassName?: string | undefined
  /** Sizing class for the header text area, beside the leading icon. */
  contentClassName?: string | undefined
  /** Layout class shared by the header text and its decorative copy. */
  contentLayoutClassName?: string | undefined
  leadingClassName?: string | undefined
  chevronClassName?: string | undefined
  titleClassName?: string | undefined
}

/**
 * Render one disclosure header and its controlled expanded content.
 * An open row that is not expandable keeps its icon in place of the chevron and offers no toggle.
 * Shallow prop comparison requires stable callbacks and React nodes to skip unchanged renders.
 * @param props - Visual content, controlled state, and interaction policy.
 * @returns the disclosure row.
 */
export const DisclosureRow = memo(function DisclosureRow({
  icon,
  title,
  open,
  expandable,
  onToggle,
  running = false,
  expandOnRowClick = false,
  previewChevron = expandable,
  keepContentWhenOpen = false,
  collapsedContent,
  headerAccessory,
  children,
  className,
  rowClassName,
  contentClassName,
  contentLayoutClassName,
  leadingClassName,
  chevronClassName,
  titleClassName,
}: DisclosureRowProps) {
  const rowExpands = expandable && expandOnRowClick
  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.currentTarget !== event.target || !rowExpands || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    onToggle()
  }
  const collapsedLeading = previewChevron
    ? (
      <>
        <span className={css.iconIdle}>{icon}</span>
        <ChevronDown className={clsx(chevronClassName, css.chevronHover)} />
      </>
    )
    : icon
  const leading = open && expandable
    ? <ChevronDown className={clsx(chevronClassName, css.chevronOpen)} />
    : collapsedLeading

  const row = (
    <div className={clsx(css.row, rowClassName)} data-disclosure-row data-expandable={rowExpands || undefined}
      role={rowExpands ? 'button' : undefined} tabIndex={rowExpands ? 0 : undefined}
      onKeyDown={rowExpands ? toggleFromKeyboard : undefined}>
      {expandable && !rowExpands ? (
        <CollapsibleTrigger asChild>
          <Button variant="ghost" type="button" className={clsx(css.leading, leadingClassName)} aria-label={title}>
            {leading}
          </Button>
        </CollapsibleTrigger>
      ) : (
        <span className={clsx(css.leading, leadingClassName)}>{leading}</span>
      )}
      <TextShimmer active={running} className={contentClassName} contentClassName={contentLayoutClassName}>
        <TextShimmer className={clsx(css.title, titleClassName)}>{title}</TextShimmer>
        {(keepContentWhenOpen || !open) && collapsedContent}
      </TextShimmer>
    </div>
  )
  return (
    <Collapsible open={open} onOpenChange={onToggle} className={clsx(css.root, className)} data-open={open || undefined}>
      <div className={css.header} data-disclosure-header data-has-accessory={!!headerAccessory || undefined}>
        {rowExpands ? <CollapsibleTrigger asChild>{row}</CollapsibleTrigger> : row}
        {headerAccessory}
      </div>
      <CollapsibleContent data-counter-disclosure="">{children}</CollapsibleContent>
    </Collapsible>
  )
})
