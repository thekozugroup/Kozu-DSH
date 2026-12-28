// @ts-check
/**
 * The contract between the merge layer and whatever carries it to a device.
 *
 * @typedef {{ name: string, color?: string }} Icon
 * @typedef {{ id: string, name: string, icon?: Icon, platform: string, arch: string, version: string, dshVersion?: string, home: string, projectsRoot: string, host: { state: 'starting' | 'ready' | 'failed', reason?: string }, hostGeneration: number, advice?: string[] }} DeviceInfo
 * @typedef {{ ok: true, value?: any, attachments?: { path: (string | number)[], bytes: Uint8Array }[] } | { ok: false, error: { code: string, message: string, details: any } }} CallResult
 *
 * @typedef {object} Device
 * @property {string} id
 * @property {DeviceInfo} info
 * @property {boolean} linked - it is connected, whether its DSH runs or not.
 * @property {boolean} online - its DSH can be reached right now.
 * @property {(endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<CallResult>} call - never rejects.
 * @property {(endpoint: string, payload: unknown, options: { signal: AbortSignal, uplink?: AsyncIterable<unknown> }) => Promise<AsyncIterable<any>>} open - rejects or throws LinkLost when the device goes away.
 */
export {}
