/** The parts of DSH's page API that Quota uses. DSH 0.3 ships no types to plugins. */
declare module '*.css'

declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  import type { ButtonHTMLAttributes, ComponentType, ReactNode, Ref } from 'react'

  export const Button: ComponentType<{
    variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'
    size?: 'md' | 'sm'
    icon?: ReactNode
    ref?: Ref<HTMLButtonElement>
  } & ButtonHTMLAttributes<HTMLButtonElement>>
  export const Switch: ComponentType<{ checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean; describedBy?: string | undefined }>
  export const Tag: ComponentType<{
    tone?: 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'; className?: string; children?: ReactNode
  }>
  export const StateDot: ComponentType<{ state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle'; size?: number }>
  /** `data-modal-autofocus` on a control inside gives it the first focus. */
  export const Modal: ComponentType<{
    open: boolean; onClose: () => void; title: string; closeLabel: string; tone?: 'warning'; description?: string
    children?: ReactNode; footer?: ReactNode; className?: string
  }>
  export function SegmentedTabs<Value extends string>(props: {
    items: readonly [Tab<Value>, ...Tab<Value>[]]; value: Value; onChange: (value: Value) => void; label: string; size?: 'sm' | 'md'; className?: string
  }): ReactNode
  interface Tab<Value extends string> { value: Value; label: ReactNode; id: string; panelId: string }
  /** Each option's panel must have the id `<id>-<value>-panel`. */
  export function SegmentedControl<Value extends string>(props: {
    id: string; value: Value; options: readonly { value: Value; label: string }[]; onChange: (next: Value) => void; label: string
  }): ReactNode

  type Icon = ComponentType<{ size?: number; className?: string }>
  export const IconCheckOutlineRegular: Icon
  export const IconChevronDownOutlineRegular: Icon
  export const IconChevronRightOutlineRegular: Icon
  export const IconChevronUpOutlineRegular: Icon
  export const IconGaugeOutlineRegular: Icon
  export const IconPlusOutlineRegular: Icon
  export const IconRefreshOutlineRegular: Icon
  export const IconWarningOutlineRegular: Icon
}
