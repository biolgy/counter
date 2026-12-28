import { useCallback } from 'react'
import { Button, Sun, Moon, Monitor } from '@counter/ui/client'
import type { PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ThemePreference } from '../theme-settings.ts'
import type { ThemeKey } from './locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { createAppearanceRowStore } from './settings-store.ts'

/** Injected business face: the preference write (t rides the standard locale seat). */
export interface AppearanceRowInjected {
  /** Switch the theme preference. */
  setTheme: (id: ThemePreference) => void
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type AppearanceRowComponentProps =
  PropsRuntime<'settings.general.item'> & PropsStore<ReturnType<typeof createAppearanceRowStore>>
  & PropsLocale<'settings.theme'> & AppearanceRowInjected

/** Cube order and icons (figma 501:30015-30017: Light, Dark, System). */
const CUBES: readonly { id: ThemePreference; labelKey: ThemeKey; Icon: typeof Sun }[] = [
  { id: 'light', labelKey: 'appearance.light', Icon: Sun },
  { id: 'dark', labelKey: 'appearance.dark', Icon: Moon },
  { id: 'system', labelKey: 'appearance.system', Icon: Monitor },
]

/**
 * Render the Appearance row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AppearanceRow({ t, setTheme, useStore }: AppearanceRowComponentProps) {
  const change = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const theme = CUBES.find(item => item.id === event.currentTarget.value)
    if (theme) setTheme(theme.id)
  }, [setTheme])
  const preference = useStore(s => s.preference)
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-4">
      <span className="text-sm">{t('appearance.title')}</span>
      <div className="flex max-w-full flex-wrap gap-1 rounded-xl bg-muted p-1">
        {CUBES.map(({ id, labelKey, Icon }) => (
          <Button key={id} size="sm" variant="ghost" className="rounded-lg px-2.5 aria-pressed:bg-background aria-pressed:shadow-sm"
            aria-pressed={preference === id} value={id} onClick={change}>
            <Icon className={preference === id ? 'text-signal' : undefined} />{t(labelKey)}
          </Button>
        ))}
      </div>
    </div>
  )
}
