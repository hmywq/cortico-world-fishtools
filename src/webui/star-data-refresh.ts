/** Access failures clear private snapshots; temporary source failures may retain a labeled one. */
export function isStarAccessError(error: unknown): boolean {
  const value=error as {status?:number;message?:string};
  return value?.status===401||value?.status===403||/STAR_(SCOPE|REALM|OWNER|ACCESS)|PERMISSION_(DENIED|REVOKED)|AUTHORIZATION_REVOKED/.test(String(value?.message??''));
}

/** Keep HTTP status even when an error body is malformed or not JSON. */
export async function readStarResponse(response: Response): Promise<any> {
  let value:any;try{value=await response.json();}catch{if(response.ok)throw Error('STAR_RESPONSE_INVALID');}
  if(!response.ok||typeof value?.error==='string'&&isStarAccessError(Error(value.error))){const error=Object.assign(Error(typeof value?.error==='string'?value.error:'STAR_HTTP_'+response.status),{status:response.status});throw error;}
  return value;
}

/** Validate a complete healthy response before any renderer state is touched. */
export async function readGraphResponse(response: Response): Promise<any> {
  const value = await readStarResponse(response);
  if (!value || !Array.isArray(value.points) || !Array.isArray(value.links) ||
      !value.stats || !Number.isFinite(value.stats.points) || !value.memory ||
      !Number.isFinite(value.memory.total) || !Array.isArray(value.memory.points) ||
      !value.memory.regions || typeof value.memory.regions !== 'object' || Array.isArray(value.memory.regions)) {
    throw Error('STAR_GRAPH_INVALID');
  }
  return value;
}

/** Compare all data, excluding only the root read timestamp; newer forced reads win. */
export function createGraphRefresh<T>({read, apply, onError, onHealthy}: {
  read(): Promise<T>; apply(value: T): void | Promise<void>;
  onError(error: Error): void; onHealthy?(): void;
}) {
  let signature: string | undefined, pending: Promise<boolean> | undefined, revision = 0;
  return {
    invalidate(): void { revision++; signature=undefined; pending=undefined; },
    refresh(force = false): Promise<boolean> {
      if (pending && !force) return pending;
      const request=++revision;
      const work = (async () => {
        try {
          const value = await read();
          if (request!==revision) return false;
          const comparable=value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.entries(value).filter(([key])=>key!=='snapshotAt')):value;
          const next = JSON.stringify(comparable);
          if (!force && signature === next) { onHealthy?.(); return false; }
          await apply(value);
          if (request!==revision) return false;
          signature = next;
          onHealthy?.();
          return true;
        } catch (error) {
          if(request===revision)onError(error instanceof Error ? error : Error(String(error)));
          return false;
        }
      })().finally(() => { if(pending===work)pending = undefined; });
      pending=work;
      return work;
    },
  };
}
