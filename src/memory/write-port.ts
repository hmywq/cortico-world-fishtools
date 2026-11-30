import type { WorldHost } from 'cortico/core/types.ts';
import type { Entry } from './store.ts';

export type WorldMemoryWriteRequest = Readonly<{
  operation: string;
  files: readonly string[];
}>;

export type WorldMemoryWritePort = Readonly<{
  begin(request: WorldMemoryWriteRequest): Promise<unknown>;
  assertCurrent?(lease: unknown): void;
  finish(lease: unknown, result: Readonly<{ status: 'committed' | 'failed' | 'unknown' }>): Promise<unknown>;
}>;
type AppendCounts = { added: number; merged: number; scrubbed: number };

export type WorldMemoryAppendPort = Readonly<{
  ownsArchiveSource?(path: string): boolean | Promise<boolean>;
  append(request: Readonly<{ operation: string; entries: readonly Entry[] }>): Promise<AppendCounts & { published: true }>;
}>;

type HostWithMemoryPort = WorldHost & { memoryWritePort?: WorldMemoryWritePort | WorldMemoryAppendPort; memoryWriteRequired?: boolean };

export async function maintenanceOwnsArchive(host: WorldHost | null | undefined, path: string) {
  const port = (host as HostWithMemoryPort | null | undefined)?.memoryWritePort;
  if (!port || !("ownsArchiveSource" in port) || !port.ownsArchiveSource) return false;
  const owned = await port.ownsArchiveSource(path);
  if (typeof owned !== "boolean") throw Error("INVALID_MEMORY_SOURCE_OWNER");
  return owned;
}

export async function appendWorldMemory<T extends AppendCounts>(
  host: WorldHost | null | undefined,
  request: WorldMemoryWriteRequest,
  entries: readonly Entry[],
  localWrite: () => T | Promise<T>,
): Promise<T | (AppendCounts & { published: true })> {
  const port = (host as HostWithMemoryPort | null | undefined)?.memoryWritePort;
  if (port && "append" in port) {
    if (typeof port.append !== "function") throw new Error("INVALID_MEMORY_WRITE_PORT");
    const receipt = await port.append({ operation: request.operation, entries: structuredClone(entries) });
    if (receipt?.published !== true) throw new Error("WORLD_MEMORY_PUBLICATION_FAILED");
    const { added, merged, scrubbed } = receipt;
    if (![added, merged, scrubbed].every(count => Number.isSafeInteger(count) && count >= 0 && count <= entries.length)) {
      throw new Error("INVALID_MEMORY_APPEND_RECEIPT");
    }
    return { added, merged, scrubbed, published: true };
  }
  return withWorldMemoryWrite(host, request, localWrite);
}

/**
 * Route a World-owned memory mutation through an optional host publication
 * port. The host owns source mapping, revision checks, refresh and publication;
 * the plugin only supplies the concrete files touched by this operation.
 * If the host has no port (legacy/test host), preserve the existing local path.
 */
export async function withWorldMemoryWrite<T>(
  host: WorldHost | null | undefined,
  request: WorldMemoryWriteRequest,
  write: () => T | Promise<T>,
): Promise<T> {
  const binding = host as HostWithMemoryPort | null | undefined;
  const port = binding?.memoryWritePort;
  if (!port) {
    if (binding?.memoryWriteRequired === true) throw new Error("MEMORY_WRITE_PORT_REQUIRED");
    return await write();
  }
  if (!("begin" in port) || typeof port.begin !== 'function' || typeof port.finish !== 'function') {
    throw new Error('INVALID_MEMORY_WRITE_PORT');
  }
  const lease = await port.begin(Object.freeze({ operation: request.operation, files: Object.freeze([...request.files]) }));
  let result: T;
  try {
    port.assertCurrent?.(lease);
    result = await write();
  } catch (error) {
    // Even a partial write must release the host's running count. Failed
    // completion keeps the source paused; cleanup cannot hide the write error.
    try { await port.finish(lease, { status: 'failed' }); } catch {}
    throw error;
  }
  const publication = await port.finish(lease, { status: 'committed' });
  if (publication && typeof publication === 'object' && 'published' in publication && publication.published !== true) {
    throw new Error('WORLD_MEMORY_PUBLICATION_FAILED');
  }
  return result;
}
