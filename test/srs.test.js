import test from 'node:test';
import assert from 'node:assert/strict';

import { parseLog, replay, dueCards, newPicks, promotions, PROMOTE_DAYS } from '../srs.js';

const DAY = 86_400_000;
const MIN = 60_000;
const e = (id, ts, w, s, g) => ({ id, ts, w, s, g });

test('parseLog 收合法行、扔坏行，ts 也认 ISO 字符串', () => {
  const text = [
    JSON.stringify(e('a', 1000, 'absorb', 0, 3)),
    JSON.stringify({ id: 'b', ts: '2026-12-01T00:00:00.000Z', w: 'angle', s: 1, g: 2 }),
    'not json',
    JSON.stringify({ id: 'c', ts: 1, w: 'x', s: 0, g: 5 }),
    JSON.stringify({ id: 'd', ts: 1, s: 0, g: 3 }),
    '',
    JSON.stringify(e('f', 2000, 'ballpoint', 0, 1)),
  ].join('\n');
  const { entries, invalid } = parseLog(text);
  assert.equal(entries.length, 3);
  assert.equal(entries[1].ts, Date.parse('2026-12-01T00:00:00.000Z'));
  assert.equal(invalid.length, 3);
  assert.deepEqual(parseLog(''), { entries: [], invalid: [] });
});

test('回放：首评间隔按档位 1/3/7 天，重来 10 分钟后再见', () => {
  const t = 1_000_000;
  const hard = replay([e('a', t, 'absorb', 0, 2)]).get('absorb#0');
  assert.equal(hard.intervalDays, 1);
  assert.equal(hard.dueAt, t + 1 * DAY);
  const good = replay([e('a', t, 'absorb', 0, 3)]).get('absorb#0');
  assert.equal(good.intervalDays, 3);
  const easy = replay([e('a', t, 'absorb', 0, 4)]).get('absorb#0');
  assert.equal(easy.intervalDays, 7);
  const again = replay([e('a', t, 'absorb', 0, 1)]).get('absorb#0');
  assert.equal(again.intervalDays, 0);
  assert.equal(again.dueAt, t + 10 * MIN);
});

test('回放：连评按倍率放大，时间序与写入序无关', () => {
  const t = 1_000_000;
  // 乱序写入，回放按 ts 排
  const st = replay([e('b', t + 3 * DAY, 'absorb', 0, 4), e('a', t, 'absorb', 0, 3)]).get('absorb#0');
  assert.equal(st.rated, 2);
  // 3 天 → 3×2.8 = 8.4（浮点上与字面量 8.4 有亿亿分位的差，到期时间用容差断言）
  assert.ok(Math.abs(st.intervalDays - 8.4) < 1e-9);
  assert.ok(Math.abs(st.dueAt - (t + 3 * DAY + 8.4 * DAY)) < 1);
  // 再连一次「一般」：8.4×2.2 = 18.48
  const st2 = replay([e('a', t, 'absorb', 0, 3), e('b', t + 3 * DAY, 'absorb', 0, 4), e('c', t + 11.4 * DAY, 'absorb', 0, 3)]).get('absorb#0');
  assert.ok(Math.abs(st2.intervalDays - 18.48) < 1e-9);
});

test('回放：重来清空连击，下次好评从首评间隔重来；困难的倍率有 1 天下限', () => {
  const t = 1_000_000;
  const st = replay([
    e('a', t, 'angle', 0, 4), // 7 天
    e('b', t + 7 * DAY, 'angle', 0, 1), // 重来
    e('c', t + 7 * DAY + 10 * MIN, 'angle', 0, 2), // 从首评重来：困难 → 1 天
  ]).get('angle#0');
  assert.equal(st.intervalDays, 1);
  assert.equal(st.streak, 1);
  assert.equal(st.dueAt, t + 7 * DAY + 10 * MIN + 1 * DAY);
  // 首评困难 1 天后再困难：max(1, 1×1.2)=1.2
  const st2 = replay([e('a', t, 'anchor', 0, 2), e('b', t + DAY, 'anchor', 0, 2)]).get('anchor#0');
  assert.ok(Math.abs(st2.intervalDays - 1.2) < 1e-9);
});

test('同一词的不同义项各算各的', () => {
  const t = 1_000_000;
  const m = replay([e('a', t, 'cover', 0, 3), e('b', t, 'cover', 1, 4), e('c', t, 'cover', 2, 1)]);
  assert.equal(m.size, 3);
  assert.equal(m.get('cover#0').intervalDays, 3);
  assert.equal(m.get('cover#1').intervalDays, 7);
  assert.equal(m.get('cover#2').intervalDays, 0);
});

test('dueCards 只收到期，按到期时间排', () => {
  const t = 1_000_000;
  const m = replay([
    e('a', t, 'absorb', 0, 3), // 到期 t+3d
    e('b', t, 'angle', 0, 4), // 到期 t+7d
    e('c', t, 'anchor', 0, 2), // 到期 t+1d
  ]);
  const now = t + 5 * DAY;
  const due = dueCards(m, now);
  assert.deepEqual(due.map((s) => s.w), ['anchor', 'absorb']);
  const later = dueCards(m, t + 30 * DAY);
  assert.equal(later.length, 3);
});

test('newPicks：同一天同池子必然同一批，池子小就全给', () => {
  const pool = ['absorb', 'anchor', 'angle', 'apple', 'ballpoint', 'cover', 'ease', 'faint', 'indeed', 'tear', 'vie', 'zinc'];
  const a = newPicks(pool, '2026-12-01');
  const b = newPicks(pool, '2026-12-01');
  assert.deepEqual(a, b);
  assert.equal(a.length, 5);
  // 结果是池子的子集且按字母序
  assert.deepEqual(a, [...a].sort());
  assert.ok(a.every((w) => pool.includes(w)));
  // 换一天（几乎必然）换一批
  const other = newPicks(pool, '2026-12-02');
  assert.notDeepEqual(a, other);
  // 池子不足 5 个 → 全给
  assert.deepEqual(newPicks(['a', 'b'], '2026-12-01'), ['a', 'b']);
  // 词序打乱进来也不影响（先排序再抽取）
  assert.deepEqual(newPicks([...pool].reverse(), '2026-12-01'), a);
});

test('promotions：间隔到 30 天、最近至少一般、还没勾上', () => {
  const t = 1_000_000;
  const m = replay([
    e('a', t, 'absorb', 0, 4), // 7
    e('b', t + 7 * DAY, 'absorb', 0, 4), // 19.6
    e('c', t + 26.6 * DAY, 'absorb', 0, 3), // 43.12 → 够 30 天，最近「一般」
    e('d', t, 'anchor', 0, 4), // 7
    e('e', t + 7 * DAY, 'anchor', 0, 4), // 19.6
    e('f', t + 26.6 * DAY, 'anchor', 0, 2), // max(1, 43.3×1.2)=51.96 天，但最近是「困难」→ 不推
    e('g', t, 'angle', 0, 4), // 7
    e('h', t + 7 * DAY, 'angle', 0, 4), // 19.6 → 不到 30，不推
  ]);
  const checked = new Set(['absorb#0']);
  const out = promotions(m, (w, s) => checked.has(`${w.toLowerCase()}#${s}`));
  // absorb 勾上了不打扰；anchor 最近是困难；angle 间隔不够 → 都不进
  assert.deepEqual(out, []);
  const out2 = promotions(m, () => false);
  assert.deepEqual(out2.map((s) => s.w), ['absorb']);
  assert.equal(out2[0].intervalDays, 43.12);
  assert.ok(PROMOTE_DAYS === 30);
});
