// @ts-check
import { lstat } from 'node:fs/promises'

/**
 * Whether something is at a path on this computer.
 * @param {string} path
 */
export const isHere = path => lstat(path).then(() => true, () => false)
