/** The parts of DSH's page API that Token uses. DSH 0.4 ships no types to plugins. */
declare module '*.css'

declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  import type { ButtonHTMLAttributes, ComponentType, ReactNode } from 'react'

  export const Button: ComponentType<{
    variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'; size?: 'md' | 'sm'; icon?: ReactNode
  } & ButtonHTMLAttributes<HTMLButtonElement>>
  export const Switch: ComponentType<{ checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean; describedBy?: string }>
  export const StateDot: ComponentType<{ state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle'; size?: number }>

  interface Retry { retryBusy: boolean; retryFailed: boolean; onRetry: () => void }
  export const FailureNotice: ComponentType<{ message: string; retryLabel?: string; children?: ReactNode } & Partial<Retry>>
  /** Keeps the message while the person tries again, and says in a toast when that fails as well. */
  export function useRetryNotice(message: string | undefined, loading: boolean, retry: () => void): Retry & { message: string | undefined }

  type Icon = ComponentType<{ size?: number; className?: string }>
  export const IconChevronDownOutlineRegular: Icon
  export const IconChevronUpOutlineRegular: Icon
  export const IconEnhanceOutlineRegular: Icon
}
