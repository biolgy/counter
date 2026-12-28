/** Adapted from https://ui.shadcn.com/r/styles/new-york-v4/calendar.json (MIT) for react-day-picker v10. */
import type * as React from 'react'
import { DayPicker, getDefaultClassNames } from 'react-day-picker'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils.ts'
import { buttonVariants } from './button.tsx'

/**
 * Single-month calendar picker built with `react-day-picker` v10 and Counter theme tokens.
 * @param props - Forwarded `DayPicker` props.
 * @returns The styled calendar element.
 */
function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  ...props
}: React.ComponentProps<typeof DayPicker>): React.JSX.Element {
  const defaults = getDefaultClassNames()
  return (
    <DayPicker
      data-slot="calendar"
      showOutsideDays={showOutsideDays}
      className={cn('bg-popover p-3 text-popover-foreground [--cell-size:2rem]', className)}
      classNames={{
        root: cn('w-fit', defaults.root),
        months: cn('relative flex flex-col gap-3', defaults.months),
        month: cn('flex w-full flex-col gap-3', defaults.month),
        nav: cn('absolute inset-x-0 top-0 flex items-center justify-between gap-1', defaults.nav),
        button_previous: cn(
          buttonVariants({ variant: 'ghost', size: 'icon' }),
          'size-7 rounded-md p-0 text-muted-foreground hover:text-foreground',
          defaults.button_previous,
        ),
        button_next: cn(
          buttonVariants({ variant: 'ghost', size: 'icon' }),
          'size-7 rounded-md p-0 text-muted-foreground hover:text-foreground',
          defaults.button_next,
        ),
        month_caption: cn('flex h-7 w-full items-center justify-center px-8 text-xs font-medium', defaults.month_caption),
        caption_label: cn('select-none text-xs font-medium', defaults.caption_label),
        weekdays: cn('flex', defaults.weekdays),
        weekday: cn('w-8 select-none text-center text-[11px] font-normal text-muted-foreground', defaults.weekday),
        week: cn('mt-1 flex w-full', defaults.week),
        day: cn('relative size-8 p-0 text-center text-xs', defaults.day),
        day_button: cn(
          buttonVariants({ variant: 'ghost', size: 'icon' }),
          'size-8 rounded-md p-0 text-xs font-normal tabular-nums aria-selected:bg-primary aria-selected:text-primary-foreground aria-selected:hover:bg-primary aria-selected:hover:text-primary-foreground',
          defaults.day_button,
        ),
        today: cn('rounded-md bg-accent/70 font-medium text-foreground', defaults.today),
        selected: cn('rounded-md', defaults.selected),
        outside: cn('text-muted-foreground/45', defaults.outside),
        disabled: cn('text-muted-foreground/40 opacity-50', defaults.disabled),
        hidden: cn('invisible', defaults.hidden),
        ...classNames,
      }}
      components={{
        Chevron: ({ orientation, className: iconClass }) => (
          orientation === 'left'
            ? <ChevronLeft className={cn('size-3.5', iconClass)} />
            : <ChevronRight className={cn('size-3.5', iconClass)} />
        ),
      }}
      {...props}
    />
  )
}

export { Calendar }
