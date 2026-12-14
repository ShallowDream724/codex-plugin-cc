import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureDirectory, readJson, writeJson } from './storage.mjs';

// A hint to the current helper, never authority to write to the thread. Only
// Codex can grant write access, and only the owner can declare itself idle.
export function writerHandoff(directory, call) {
  const base = dirname(directory);
  const writers = join(base, 'thread-writers');
  const owner = basename(directory);
  const hint = id => join(writers, createHash('sha256').update(id).digest('hex') + '.json');

  async function remember(threadId) {
    await ensureDirectory(writers);
    await writeJson(hint(threadId), { owner, pid: process.pid });
  }

  async function request(threadId) {
    const peer = await readJson(hint(threadId), null);
    if (!peer || !/^[0-9a-f]{32}$/.test(peer.owner) || peer.owner === owner) return 'external';
    const path = join(base, peer.owner, 'endpoint.json');
    const endpoint = await readJson(path, null);
    if (!endpoint || endpoint.pid !== peer.pid) return 'external';
    // An ordinary sidebar read may overlap the first request. Never ask a
    // different helper, or repeat a turn/start, when the response is uncertain.
    const deadline = performance.now() + 4000;
    for (let attempt = 0; attempt < 4; attempt++) {
      const reply = await call(endpoint, { operation: 'yield_writer', args: { threadId } }, 1500);
      if (reply.stopped) {
        // A closing helper removes its endpoint after the app-server exits.
        while (performance.now() < deadline) {
          if ((await readJson(path, null))?.token !== endpoint.token) return 'released';
          await sleep(40);
        }
        return 'busy';
      }
      if (reply.reason !== 'busy') return reply.reason ?? 'external';
      if (performance.now() >= deadline) break;
      await sleep(80 * (attempt + 1));
    }
    return 'busy';
  }
  return { remember, request };
}
