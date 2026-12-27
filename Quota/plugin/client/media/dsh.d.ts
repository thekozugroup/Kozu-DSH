/** More of DSH's page API than ../dsh.d.ts has: the parts a tool row is made of. */
declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  import type { ComponentType, ReactNode } from 'react'

  export const DisclosureRow: ComponentType<{
    icon: ReactNode; title: string; open: boolean; expandable: boolean; onToggle: () => void; running?: boolean
    expandOnRowClick?: boolean; keepContentWhenOpen?: boolean; collapsedContent?: ReactNode; children?: ReactNode
  }>
  export const TextShimmer: ComponentType<{ children: ReactNode }>
  export const InspectButton: ComponentType<{ label: string; onClick: () => void }>
  export const IconSparkleRegular: ComponentType<{ size?: number }>
}
