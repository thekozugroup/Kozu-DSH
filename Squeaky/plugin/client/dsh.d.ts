/** The parts of DSH's page API that Squeaky uses. DSH ships no types to plugins. */
declare module '*.css'

declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  import type { ButtonHTMLAttributes, ComponentType, KeyboardEventHandler, ReactNode, Ref } from 'react'

  export const Button: ComponentType<{
    variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'
    size?: 'md' | 'sm'
    icon?: ReactNode
    ref?: Ref<HTMLButtonElement>
  } & ButtonHTMLAttributes<HTMLButtonElement>>
  /** `modalAutofocus` gives it the first focus in a dialog. */
  export const Checkbox: ComponentType<{ checked: boolean, onChange: (next: boolean) => void, label: string, disabled?: boolean, className?: string, modalAutofocus?: boolean }>
  export const Switch: ComponentType<{ checked: boolean, onChange: (next: boolean) => void, label: string, disabled?: boolean, describedBy?: string | undefined }>
  export const StateDot: ComponentType<{ state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle', size?: number }>
  /** `data-modal-autofocus` on a control inside gives it the first focus. */
  export const Modal: ComponentType<{
    open: boolean, onClose: () => void, title: string, closeLabel: string, description?: string, backdropBlur?: boolean
    children?: ReactNode, footer?: ReactNode, className?: string, onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>
  }>
  /** Each option's panel must have the id `<id>-<value>-panel`. */
  export function SegmentedControl<Value extends string>(props: {
    id: string, value: Value, options: readonly { value: Value, label: string }[], onChange: (next: Value) => void, label: string
  }): ReactNode
  /** `portal`: Settings would cut it off otherwise. */
  export const Menu: ComponentType<{
    open: boolean, onClose: () => void, anchor: ReactNode, align?: 'start' | 'end', portal?: boolean, autoFocus?: boolean
    items?: readonly { id: string, label: string }[], selectedId?: string, onSelect?: (id: string) => void, children?: ReactNode
  }>
  /** With `disabledReason` a disabled item can still be reached, and says why. */
  export const MenuItemButton: ComponentType<{
    children: ReactNode, onSelect: () => void, icon?: ReactNode, disabled?: boolean, disabledReason?: string | undefined, danger?: boolean, separatorBefore?: boolean
  }>
  export const Toast: ComponentType<{
    text: string, icon?: ReactNode, tone?: 'success', holdMs?: number, onDone: () => void, actions?: readonly { label: string, onClick: () => void }[]
  }>
  /** Cut off at its start when there is no room. */
  export const PathLabel: ComponentType<{ path: string, className?: string }>
  /** Whether a dialog lies above it. */
  export function isBehindModal(element: HTMLElement | null): boolean
  /** Whether it worked. */
  export function writeClipboard(text: string): Promise<boolean>

  type Icon = ComponentType<{ size?: number, className?: string }>
  export const IconCheckCircleOutlineRegular: Icon
  export const IconChevronDownOutlineRegular: Icon
  export const IconCopyOutlineRegular: Icon
  export const IconEllipsisOutlineRegular: Icon
  export const IconFolderCloseRegular: Icon
  export const IconNewChatOutlineRegular: Icon
  export const IconPinOutlineRegular: Icon
  export const IconQuestionOutlineRegular: Icon
  export const IconRefreshOutlineRegular: Icon
  export const IconSparkleRegular: Icon
  export const IconTrashOutlineRegular: Icon
  export const IconWarningOutlineRegular: Icon
}
