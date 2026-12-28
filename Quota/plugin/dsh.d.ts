/** Packages of DSH the host half uses. DSH 0.3 ships no types to plugins. */
declare module '@deepseek-ai/dsh-tools'
declare module '@earendil-works/pi-ai/providers/all'
declare module 'react-dom' {
  import type { ReactNode, ReactPortal } from 'react'
  export function createPortal(children: ReactNode, container: Element): ReactPortal
}
