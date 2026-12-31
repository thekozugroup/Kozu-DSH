/** Packages of DSH the Host half uses. DSH ships no types to plugins. */
declare module '@deepseek-ai/dsh-atomic-write' {
  export function withFileLock<T>(filename: string, operation: () => Promise<T>, options?: { waitMs?: number }): Promise<T>
  export function writeFileAtomic(filename: string, content: string, options?: { mode?: number, dirMode?: number }): Promise<void>
}
declare module '@deepseek-ai/dsh-home-paths' {
  export function dshHomePath(...segments: string[]): string
  export function dshPath(category: 'config' | 'data' | 'state' | 'cache', ...segments: string[]): string
}
declare module '@deepseek-ai/dsh-native-command' {
  export function revealNativePath(path: string, signal: AbortSignal): Promise<void>
}
declare module '@deepseek-ai/schemastery' {
  const z: any
  export default z
}
declare module 'react-dom' {
  import type { ReactNode, ReactPortal } from 'react'
  export function createPortal(children: ReactNode, container: Element): ReactPortal
}
