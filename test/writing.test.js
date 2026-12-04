import test from 'node:test';
import assert from 'node:assert/strict';

import { parse, serialize, findBlock, planSetLevel, planSetNote, applyWritingEdits, planReplaceBlock, planDeleteBlock, dayKind, todayStr, LEVELS } from '../writing.js';

const CANON = ['## absorb', '- 档 2 · 上次 2026-12-05', '- 批注：absorb information 常用', '', '## crumble', '- 档 1 · 上次 2026-12-06'].join('\n') + '\n';

test('读得懂就往返一致：段落顺序、档位、日期、批注都不丢', () => {
  const { blocks, errors } = parse(CANON);
  assert.deepEqual(errors, []);
  assert.deepEqual(blocks.map((b) => b.word), ['absorb', 'crumble']);
  assert.equal(blocks[0].level, 2);
  assert.equal(blocks[0].date, '2026-12-05');
  assert.equal(blocks[0].note, 'absorb information 常用');
  assert.equal(blocks[1].note, null);
  assert.equal(serialize(blocks), CANON);
});

test('只认那一种写法：散行、越界档位、重复词头、重复行一律报错', () => {
  const kinds = (text) => parse(text).errors.map((e) => e.type);
  assert.deepEqual(kinds('- 档 2 · 上次 2026-12-05\n'), ['orphanLine']);
  assert.deepEqual(kinds('## absorb\n随便一句话\n'), ['unknownLine']);
  assert.deepEqual(kinds('## absorb\n- 档 4 · 上次 2026-12-05\n'), ['unknownLine']);
  assert.deepEqual(kinds('## absorb\n## absorb\n'), ['duplicateWord']);
  assert.deepEqual(kinds('## absorb\n- 档 1\n- 档 2\n'), ['duplicateLevel']);
  assert.deepEqual(kinds('## absorb\n- 批注：a\n- 批注：b\n'), ['duplicateNote']);
  assert.deepEqual(kinds('## absorb\n- 档 1\n\n## crumble\n- 档 2\n'), []);
});

test('段落可以只有批注（人先记一笔，工具还没判过档）', () => {
  const { blocks, errors } = parse('## sharp\n- 批注：脑子快那条\n');
  assert.deepEqual(errors, []);
  assert.equal(blocks[0].level, null);
  assert.equal(blocks[0].note, '脑子快那条');
});

test('空清单第一次写：直接成段，不留前导空行', () => {
  const plan = planSetLevel('', 'absorb', 2, '2026-12-07');
  assert.ok(!plan.error);
  const text = applyWritingEdits('', plan.edits);
  assert.equal(text, '## absorb\n- 档 2 · 上次 2026-12-07\n');
  assert.deepEqual(parse(text).errors, []);
});

test('新段落按排序键插到该在的位置，不在末尾乱接', () => {
  const start = '## angle\n- 档 1\n\n## attic\n- 档 2\n';
  const plan = planSetLevel(start, 'apply', 3, '2026-12-07');
  const text = applyWritingEdits(start, plan.edits);
  assert.deepEqual(parse(text).blocks.map((b) => b.word), ['angle', 'apply', 'attic']);
});

test('改档位只动那一行，批注与别的段落一个字都不变', () => {
  const plan = planSetLevel(CANON, 'absorb', 3, '2026-12-20');
  const text = applyWritingEdits(CANON, plan.edits);
  assert.ok(text.includes('- 批注：absorb information 常用'));
  assert.ok(text.includes('- 档 3 · 上次 2026-12-20'));
  assert.ok(text.includes('- 档 1 · 上次 2026-12-06'));
  assert.equal(text.split('\n').length, CANON.split('\n').length);
});

test('同档同日算 noop，不产生多余备份', () => {
  const plan = planSetLevel(CANON, 'absorb', 2, '2026-12-05');
  assert.equal(plan.noop, true);
  assert.deepEqual(plan.edits, []);
});

test('没有档位行的段落，档位插到词头下面而不是批注后面', () => {
  const plan = planSetLevel('## sharp\n- 批注：脑子快\n', 'sharp', 2, '2026-12-07');
  const text = applyWritingEdits('## sharp\n- 批注：脑子快\n', plan.edits);
  assert.equal(text, '## sharp\n- 档 2 · 上次 2026-12-07\n- 批注：脑子快\n');
});

test('档位与日期非法、清单读不懂，都拒绝写入', () => {
  assert.equal(planSetLevel(CANON, 'absorb', 9, '2026-12-07').error.code, 'badLevel');
  assert.equal(planSetLevel(CANON, 'absorb', 2, '2026-12-7').error.code, 'badDate');
  assert.equal(planSetLevel(CANON, '  ', 2, '2026-12-07').error.code, 'badWord');
  assert.equal(planSetLevel('## absorb\n看不懂的一行\n', 'absorb', 2, '2026-12-07').error.code, 'writingBroken');
});

test('批注归人：新增、改写、清空删行、换行压平', () => {
  const added = applyWritingEdits(CANON, planSetNote(CANON, 'crumble', '别和 break 混').edits);
  assert.ok(added.includes('- 批注：别和 break 混'));
  const changed = applyWritingEdits(added, planSetNote(added, 'crumble', '改一个字').edits);
  assert.ok(changed.includes('- 批注：改一个字') && !changed.includes('别和 break 混'));
  const cleared = applyWritingEdits(changed, planSetNote(changed, 'crumble', '').edits);
  assert.ok(!cleared.includes('改一个字'));
  assert.equal(parse(cleared).blocks.find((b) => b.word === 'crumble').note, null);
  const flat = applyWritingEdits(CANON, planSetNote(CANON, 'crumble', '两行\n而已').edits);
  assert.ok(flat.includes('- 批注：两行 而已'));
  assert.equal(planSetNote(CANON, 'brandnew', '').noop, true);
  const created = applyWritingEdits(CANON, planSetNote(CANON, 'anchor', '先记一笔').edits);
  assert.equal(findBlock(parse(created), 'anchor').level, null);
});

test('一次改多段不互相位移', () => {
  const p1 = planSetLevel(CANON, 'absorb', 3, '2026-12-20').edits[0];
  const p2 = planSetNote(CANON, 'crumble', '补一句').edits[0];
  const text = applyWritingEdits(CANON, [p1, p2]);
  const { blocks } = parse(text);
  assert.equal(blocks[0].level, 3);
  assert.equal(blocks[1].note, '补一句');
});

test('整段替换与删除也不在被读坏的清单上动刀（D72）', () => {
  const broken = '## absorb\n- 看不懂的一行\n';
  for (const plan of [planReplaceBlock(broken, 'absorb', { word: 'absorb', level: 2, date: '2026-12-04', note: null }), planDeleteBlock(broken, 'absorb')]) {
    assert.equal(plan.error.code, 'writingBroken', '解析器都读不懂就别按行号盖写');
    assert.equal(plan.edits, undefined);
  }
  // 读得懂就照旧干活
  const ok = planReplaceBlock(CANON, 'absorb', { word: 'absorb', level: 3, date: '2026-12-04', note: '写过' });
  assert.ok(!ok.error);
  assert.match(applyWritingEdits(CANON, ok.edits), /- 档 3 · 上次 2026-12-04/);
  const del = planDeleteBlock(CANON, 'absorb');
  assert.match(applyWritingEdits(CANON, del.edits), /^## crumble/);
});

test('档位常量与星期口径', () => {
  assert.deepEqual(LEVELS, [1, 2, 3]);
  assert.equal(todayStr(Date.parse('2026-12-06T12:00:00')), '2026-12-06');
  assert.equal(dayKind(Date.parse('2026-12-07T09:00:00')), 'weekday');
  assert.equal(dayKind(Date.parse('2026-12-05T09:00:00')), 'weekend');
  assert.equal(dayKind(Date.parse('2026-12-06T09:00:00')), 'weekend');
});
