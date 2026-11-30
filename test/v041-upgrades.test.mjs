import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FishToolsWorld } from '../src/world.ts';
import { FISHTOOLS_DEFAULTS, resolveEnabledModules } from '../src/config.ts';
import { loadEntries, writeTextAtomic } from '../src/memory/store.ts';
import { formatMemoryBlockRichWithBudget } from '../src/memory/inject.ts';
import { needsColdLookup } from '../src/memory/coldrecall.ts';

test('preset & modules dynamic tool gating preserves full default and trims lean mode by >50%', () => {
  const fullCfg = structuredClone(FISHTOOLS_DEFAULTS);
  const fullWorld = new FishToolsWorld({ cfg: fullCfg });
  const fullTools = fullWorld.tools();
  assert.equal(fullTools.length, 8);

  const leanCfg = { ...structuredClone(FISHTOOLS_DEFAULTS), preset: 'lean' };
  const leanWorld = new FishToolsWorld({ cfg: leanCfg });
  const leanTools = leanWorld.tools();
  assert.deepEqual(
    leanTools.map((t) => t.name).sort(),
    ['fish_check', 'fish_memory', 'fish_note']
  );

  const fullChars = JSON.stringify(fullTools.map((t) => ({ n: t.name, d: t.description, p: t.parameters }))).length;
  const leanChars = JSON.stringify(leanTools.map((t) => ({ n: t.name, d: t.description, p: t.parameters }))).length;
  const savedRatio = 1 - leanChars / fullChars;
  assert.ok(savedRatio > 0.5, `expected >50% schema reduction, got ${(savedRatio * 100).toFixed(1)}%`);

  const customMods = resolveEnabledModules({ preset: 'custom', modules: { sticker: false, life: false } });
  assert.equal(customMods.sticker, false);
  assert.equal(customMods.life, false);
  assert.equal(customMods.want, true);
  assert.equal(customMods.shihai, true);
});

test('writeTextAtomic fsync and loadEntries corrupt-file quarantine preserve evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fishbrain-store-test-'));
  try {
    const file = join(dir, 'entries.jsonl');
    const validLine = JSON.stringify({
      id: 'e_1',
      text: '完整记录',
      t: '2026-11-30T10:00:00Z',
      region: 'episode',
      tags: [],
      level: 'normal',
      weight: 2,
      valence: 0,
      hits: 0,
      lastHitAt: '2026-11-30T10:00:00Z',
      src: { file: 'a.md', line: 1, speaker: 'owner', chat: 'pet' },
    });
    writeTextAtomic(file, `${validLine}\n{broken_truncated_json`);
    assert.ok(readFileSync(file, 'utf8').includes('完整记录'));

    const loaded = loadEntries(file);
    assert.equal(loaded.length, 1);
    const files = readdirSync(dir);
    assert.ok(
      files.some((f) => f.startsWith('entries.jsonl.corrupt-')),
      `expected .corrupt-* backup file in ${files.join(', ')}`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatMemoryBlockRichWithBudget reports accurate kept/dropped/tokens stats', () => {
  const hits = Array.from({ length: 6 }, (_, i) => ({
    id: `e_b_${i}`,
    text: `第 ${i + 1} 条测试记忆正文内容，用于检查预算统计与截断计数是否准确。`,
    t: '2026-11-30T10:00:00Z',
    region: 'episode',
    tags: [],
    level: 'important',
    weight: 4,
    valence: 0,
    hits: 0,
    lastHitAt: '2026-11-30T10:00:00Z',
    final: 0.9 - i * 0.05,
    src: { file: 'a.md', line: i + 1, speaker: 'owner', chat: 'pet' },
  }));
  const report = formatMemoryBlockRichWithBudget(hits, { maxChars: 1200, expand: 3 });
  assert.equal(report.kept, 3);
  assert.equal(report.dropped, 3);
  assert.equal(report.chars, report.text.length);
  assert.ok(report.tokens > 0);
});

test('coldrecall stopword filter blocks colloquial fillers and allows real anchors', () => {
  const stop = needsColdLookup('是什么', [], { anchors: ['是什么', '怎么回事'] });
  const real = needsColdLookup('去年去杭州玩', [], { anchors: ['去年', '杭州'] });
  assert.equal(stop.need, false);
  assert.equal(real.need, true);
});
