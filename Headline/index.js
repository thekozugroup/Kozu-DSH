import z from '@deepseek-ai/schemastery';
import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const Config = z.object({
  mode: z.union(['svg', 'text']).default('svg').volatile(),
  graphic: z.union(['original', 'custom', 'deepseek', 'icon']).default('custom').volatile(),
  icon: z.string().max(120).default('').volatile(),
  textSource: z.union(['custom', 'machine', 'date']).default('custom').volatile(),
  dateFormat: z.string().max(40).default('YYMMDD').volatile(),
  text: z.string().max(40).default('').volatile(),
  svg: z.string().max(65536).default('').volatile(),
  spacesView: z.boolean().default(true).volatile(),
  spaces: z.array(z.object({ id: z.string().max(40), name: z.string().max(40), icon: z.string().max(120).default(''), projects: z.array(z.string()) })).default([]).volatile(),
  projectIcons: z.dict(z.string().max(120)).default({}).volatile(),
});

export const inject = ['webServer'];

export async function machineName(signal) {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await run('/usr/sbin/scutil', ['--get', 'ComputerName'], { timeout: 2000, maxBuffer: 4096, signal });
      if (stdout.trim()) return stdout.trim();
    } catch (error) { if (signal?.aborted) throw error; }
  }
  return hostname().replace(/\.local$/, '');
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/headline/machine-name', auth: 'required',
    resource: async (request, peer) => peer?.principal.kind === 'owner'
      ? Response.json({ name: await machineName(request.signal) }, { headers: { 'cache-control': 'no-store' } })
      : new Response(null, { status: 403 }),
  }), 'headline: machine name');
}
