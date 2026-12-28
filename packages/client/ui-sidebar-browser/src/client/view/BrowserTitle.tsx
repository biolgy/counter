/** Live Browser tab title from the Browser store. */
import type { ReactNode } from 'react'
import { Globe } from '@counter/ui/client'
import type { PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import { currentBrowserTarget } from '../browser/BrowserPersistence.ts'
import type { BrowserStore } from '../browser/store.ts'
import css from './Browser.module.css'

/** Browser title props assembled by the Sidebar title seat. */
export type BrowserTitleProps = PropsRuntime<'sidebar.right.pane.tab.title'> & PropsStore<BrowserStore>

/** Browser icon and current host name. */
export function BrowserTitle({ useTabInfo, useStore }: BrowserTitleProps): ReactNode {
  const { tab } = useTabInfo()
  const entry = useStore(state => currentBrowserTarget(state.byTab[tab.id]))
  return <><Globe size={14} className={css.titleIcon} />{entry?.title ?? tab.title}</>
}
