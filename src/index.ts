/**
 * World 定义：Coo 的装配层按这个挂载，Core 按这个构造实例。
 * 移植参照 `cortico-world-fatfish/src/definition.ts`（同样是 kind:world / api:6）。
 */
import type { WorldDefinition, WorldContext } from 'cortico/world.ts';
import { FISHTOOLS_DEFAULTS, FISHTOOLS_ID, fishtoolsConfigGroups, readNativeFishtoolsSettings, type FishToolsConfigSection } from './config.ts';
import { FishToolsWorld } from './world.ts';

export const FISHTOOLS: WorldDefinition<FishToolsConfigSection> = {
  id: FISHTOOLS_ID,
  label: '鱼脑',
  defaults: () => structuredClone(FISHTOOLS_DEFAULTS),
  preflight: (ctx: WorldContext<FishToolsConfigSection>) => {
    const stickerIdx = String(ctx.cfg?.sticker?.indexFile ?? '').trim();
    if (!stickerIdx && ctx.cfg?.enabled !== false) {
      throw new Error(`worlds.${FISHTOOLS_ID}.sticker.indexFile 没配，找不到表情库索引。`);
    }
  },
  create: (ctx: WorldContext<FishToolsConfigSection>) =>
    new FishToolsWorld({
      cfg: ctx.cfg,
      secret: (name: string) => ctx.secret(name),
    }),
};

export { fishtoolsConfigGroups, readNativeFishtoolsSettings, FishToolsWorld };
export default FISHTOOLS;
