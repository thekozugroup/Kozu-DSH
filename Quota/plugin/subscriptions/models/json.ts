// Reading JSON from outside, where nothing can be taken for granted.
export type Fields = Record<string, unknown>
export const fields = (value: unknown): Fields | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : undefined
/** A text with something in it. */
export const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
export const objects = (value: unknown): Fields[] => Array.isArray(value) ? value.map(fields).filter(entry => entry !== undefined) : []
