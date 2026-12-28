/** Inline exit status for a settled command. */
import { Badge } from '@counter/ui/client'
import css from './ExitCodeBadge.module.css'

/**
 * Render a neutral capsule with a failure dot and a localized exit status.
 * @param props - localized exit code or terminating signal label.
 * @returns the exit status capsule.
 */
export function ExitCodeBadge({ label }: { label: string }) {
  return (
    <Badge variant="secondary" className={css.badge}>
      <span className={css.dot} aria-hidden />
      {label}
    </Badge>
  )
}
