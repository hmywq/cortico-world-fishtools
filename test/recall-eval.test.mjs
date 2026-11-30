import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { search } from '../src/memory/search.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'recall-eval.json'), 'utf8')
);

const nowIso = '2026-11-30T12:00:00.000Z';
const entries = fixture.cases.map((c, idx) => ({
  id: c.id,
  text: c.text,
  t: nowIso,
  region: 'episode',
  tags: c.tags,
  level: 'important',
  weight: 4.0,
  valence: 0.2,
  hits: 0,
  lastHitAt: nowIso,
  src: {
    file: `2026-11-30/eval-${idx + 1}.md`,
    line: idx + 1,
    speaker: 'owner',
    chat: 'pet',
  },
}));

test('fixed Chinese colloquial recall benchmark meets dual threshold', () => {
  let total = 0;
  let matched = 0;
  let misses = 0;

  for (const c of fixture.cases) {
    for (const ask of c.asks) {
      total += 1;
      const hits = search(entries, ask, { topK: fixture.topK, now: Date.parse(nowIso) });
      const rank = hits.findIndex((h) => h.id === c.id);
      if (rank >= 0 && rank < fixture.topK) {
        matched += 1;
      } else {
        misses += 1;
      }
    }
  }

  const rate = matched / total;
  assert.ok(
    rate >= fixture.minRate,
    `recall@${fixture.topK} rate ${(rate * 100).toFixed(1)}% < minRate ${(fixture.minRate * 100).toFixed(1)}%`
  );
  assert.ok(
    misses <= fixture.maxMisses,
    `misses ${misses} > maxMisses ${fixture.maxMisses}`
  );
});

test('empty query returns empty hits', () => {
  const hits = search(entries, '   ', { topK: 5, now: Date.parse(nowIso) });
  assert.equal(hits.length, 0);
});
