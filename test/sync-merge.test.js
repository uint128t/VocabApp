import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { mergeLog, mergeVocab, mergeWriting, diffCounts } from '../sync.js';
import { parse } from '../vocab.js';
import { parse as parseWriting, serialize as serializeWriting } from '../writing.js';
import { realVocabFile } from './real-vocab.js';

// 三方合并的纯函数测试：13 种词条组合逐行过，外加日志并集、非词条行守卫、结果校验。

const sense = (level, def, ex, checked = false) => `  - [${checked ? 'x' : ' '}] #${level} - ${def} - ${ex}`;
const entry = (word, ...senses) => [`- ${word}`, ...senses].join('\n');
const doc = (...entries) => `### A\n\n${entries.join('\n\n')}\n`;

const ABSORB = entry('absorb', sense('B1', 'take in', 'Plants absorb water.'));
const ABSORB2 = entry('absorb', sense('B1', 'take in', 'Plants absorb water.', true), sense('B2', 'fascinate', 'She was absorbed in her book.'));
const ANCHOR = entry('anchor', sense('B2', 'a heavy hook', 'The anchor sank.'));
const ANCHOR2 = entry('anchor', sense('B2', 'fix in place', 'They anchored the tent.'));
const ANGLE = entry('angle', sense('A2', 'the space between two lines', 'The angle was 45 degrees.'));
const APPLE = entry('apple', sense('A1', 'a round fruit', 'She ate an apple.'));

const word = (text, w) => parse(text).entries.find((e) => e.word === w) || null;
const block = (e) => (e ? [e.raw, ...e.childLines].join('\n') : null);
const words = (text) => parse(text).entries.map((e) => e.word);

test('nothing changed returns theirs untouched', () => {
  const r = mergeVocab({ base: doc(ABSORB, ANCHOR), ours: doc(ABSORB, ANCHOR), theirs: doc(ABSORB, ANCHOR) });
  assert.equal(r.error, undefined);
  assert.equal(r.text, doc(ABSORB, ANCHOR));
  assert.deepEqual(r.conflicts, []);
  assert.deepEqual(r.changes, { added: 0, removed: 0, changed: 0 });
});

test('only ours changed: ours wins and counts as changed', () => {
  const base = doc(ABSORB, ANCHOR);
  const r = mergeVocab({ base, ours: doc(ABSORB2, ANCHOR), theirs: base });
  assert.equal(block(word(r.text, 'absorb')), ABSORB2);
  assert.equal(block(word(r.text, 'anchor')), ANCHOR);
  assert.deepEqual(r.conflicts, []);
  assert.deepEqual(r.changes, { added: 0, removed: 0, changed: 1 });
  // 勾选状态也是内容的一部分
  const r2 = mergeVocab({ base, ours: doc(ABSORB, ANCHOR2), theirs: base });
  assert.equal(block(word(r2.text, 'anchor')), ANCHOR2);
});

test('only theirs changed: the canvas is theirs already', () => {
  const base = doc(ABSORB, ANCHOR);
  const r = mergeVocab({ base, ours: base, theirs: doc(ABSORB2, ANCHOR) });
  assert.equal(r.text, doc(ABSORB2, ANCHOR));
  assert.deepEqual(r.changes, { added: 0, removed: 0, changed: 0 });
});

test('both changed the same way: no conflict', () => {
  const base = doc(ABSORB, ANCHOR);
  const r = mergeVocab({ base, ours: doc(ABSORB2, ANCHOR), theirs: doc(ABSORB2, ANCHOR) });
  assert.equal(r.text, doc(ABSORB2, ANCHOR));
  assert.deepEqual(r.conflicts, []);
});

test('both changed differently: 默认取远端，本机那版进冲突清单等着取回（D70）', () => {
  const base = doc(ABSORB, ANCHOR);
  const oursLocal = entry('absorb', sense('B1', 'take in', 'Plants absorb water.', true));
  const theirsRemote = ABSORB2;
  const r = mergeVocab({ base, ours: doc(oursLocal, ANCHOR), theirs: doc(theirsRemote, ANCHOR) });
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].word, 'absorb');
  assert.equal(r.conflicts[0].base, ABSORB);
  assert.equal(r.conflicts[0].ours, oursLocal);
  assert.equal(r.conflicts[0].theirs, theirsRemote);
  assert.equal(block(word(r.text, 'absorb')), theirsRemote, '合并结果是远端那一版');
  assert.deepEqual(words(r.text), ['absorb', 'anchor']);
});

test('theirs deleted an untouched word: deletion adopted', () => {
  const r = mergeVocab({ base: doc(ABSORB, ANCHOR), ours: doc(ABSORB, ANCHOR), theirs: doc(ANCHOR) });
  assert.deepEqual(words(r.text), ['anchor']);
  assert.deepEqual(r.changes, { added: 0, removed: 1, changed: 0 });
});

test('ours deleted an untouched word: deleted from the canvas', () => {
  const r = mergeVocab({ base: doc(ABSORB, ANCHOR), ours: doc(ANCHOR), theirs: doc(ABSORB, ANCHOR) });
  assert.deepEqual(words(r.text), ['anchor']);
  // 删词条留下的空行与 App 自己删词（planDeleteEntry）一致，不额外收拾
  assert.equal(block(word(r.text, 'anchor')), ANCHOR);
  assert.deepEqual(parse(r.text).errors, []);
  assert.deepEqual(r.changes, { added: 0, removed: 1, changed: 0 });
});

test('theirs deleted, ours edited: 照远端删掉，本机那版记在冲突清单里', () => {
  const r = mergeVocab({ base: doc(ABSORB, ANCHOR), ours: doc(ABSORB2, ANCHOR), theirs: doc(ANCHOR) });
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].theirs, null);
  assert.equal(r.conflicts[0].ours, ABSORB2);
  assert.equal(word(r.text, 'absorb'), null, '远端删了就删了，本机那版从备份取回');
  assert.deepEqual(words(r.text), ['anchor']);
});

test('ours deleted, theirs edited: conflict and theirs stays', () => {
  const r = mergeVocab({ base: doc(ABSORB, ANCHOR), ours: doc(ANCHOR2), theirs: doc(ABSORB2, ANCHOR2) });
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].word, 'absorb');
  assert.equal(r.conflicts[0].ours, null);
  assert.equal(r.conflicts[0].theirs, ABSORB2);
  assert.deepEqual(words(r.text), ['absorb', 'anchor']);
  assert.equal(block(word(r.text, 'absorb')), ABSORB2);
  assert.equal(block(word(r.text, 'anchor')), ANCHOR2);
});

test('ours added a word: inserted at its sort position', () => {
  const base = doc(ANCHOR, APPLE);
  const r = mergeVocab({ base, ours: doc(ANCHOR, ANGLE, APPLE), theirs: base });
  assert.deepEqual(words(r.text), ['anchor', 'angle', 'apple']);
  assert.equal(block(word(r.text, 'angle')), ANGLE);
  assert.deepEqual(r.changes, { added: 1, removed: 0, changed: 0 });
  // 章节里原来一个词都没有 / 字母还没有章节，也交给规划器
  const r2 = mergeVocab({ base: '', ours: doc(ABSORB), theirs: '' });
  assert.deepEqual(words(r2.text), ['absorb']);
});

test('theirs added a word: already on the canvas', () => {
  const base = doc(ANCHOR);
  const r = mergeVocab({ base, ours: base, theirs: doc(ANCHOR, ANGLE) });
  assert.equal(r.text, doc(ANCHOR, ANGLE));
  assert.deepEqual(r.changes, { added: 0, removed: 0, changed: 0 });
});

test('both added the same word: identical is fine, different is a conflict', () => {
  const base = doc(ANCHOR);
  const same = mergeVocab({ base, ours: doc(ANCHOR, ANGLE), theirs: doc(ANCHOR, ANGLE) });
  assert.deepEqual(same.conflicts, []);
  const other = entry('angle', sense('B2', 'to fish', 'He angled his line.'));
  const diff = mergeVocab({ base, ours: doc(ANCHOR, ANGLE), theirs: doc(ANCHOR, other) });
  assert.equal(diff.conflicts.length, 1);
  assert.equal(diff.conflicts[0].base, null);
  assert.equal(block(word(diff.text, 'angle')), other, '两边各自新建同一个词：留远端那一版');
});

test('several operations at once land without stepping on each other', () => {
  const base = doc(ABSORB, ANCHOR, ANGLE, APPLE);
  // 本地：改 absorb、删 anchor、加 aardvark；远端：改 apple、加 apricot
  const aardvark = entry('aardvark', sense('C2', 'an insect-eating animal', 'An aardvark dug a hole.'));
  const apricot = entry('apricot', sense('B1', 'a small orange fruit', 'The apricot was ripe.'));
  const apple2 = entry('apple', sense('A1', 'a round fruit', 'She ate an apple.'), sense('A1', 'a tech company', 'Apple makes phones.'));
  const r = mergeVocab({
    base,
    ours: doc(ABSORB2, ANGLE, APPLE, aardvark),
    theirs: doc(ABSORB, ANCHOR, ANGLE, apple2, apricot),
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(words(r.text), ['aardvark', 'absorb', 'angle', 'apple', 'apricot']);
  assert.equal(block(word(r.text, 'absorb')), ABSORB2);
  assert.equal(block(word(r.text, 'apple')), apple2);
  assert.deepEqual(parse(r.text).errors, []);
  assert.deepEqual(r.changes, { added: 1, removed: 1, changed: 1 });
});

test('stray lines we added or removed are carried onto the canvas', () => {
  const base = `<!-- notes -->\n### A\n\n${ABSORB}\n\n<!-- tail -->\n${ANCHOR}\n`;
  const oursAdded = `<!-- notes -->\n### A\n\n${ABSORB}\n\n<!-- mine -->\n<!-- tail -->\n${ANCHOR}\n`;
  const r = mergeVocab({ base, ours: oursAdded, theirs: base });
  assert.equal(r.error, undefined);
  const lines = r.text.split('\n');
  const absorbEnd = lines.findIndex((l) => l.startsWith('  - ['));
  assert.equal(lines[absorbEnd + 1], '');
  assert.equal(lines[absorbEnd + 2], '<!-- mine -->');
  assert.equal(lines[absorbEnd + 3], '<!-- tail -->');
  // 本地删掉 tail，画布里也跟着没有
  const oursRemoved = base.replace('\n<!-- tail -->', '');
  const r2 = mergeVocab({ base, ours: oursRemoved, theirs: base });
  assert.equal(r2.text.includes('<!-- tail -->'), false);
  assert.equal(r2.text.includes('<!-- notes -->'), true);
});

test('broken input is refused with a distinct code', () => {
  const bad = `- broken\n  - [ ] #B1 - only one part\n`;
  const r = mergeVocab({ base: doc(ABSORB), ours: doc(ABSORB), theirs: bad });
  assert.equal(r.error.code, 'syncBadRemote');
  const r2 = mergeVocab({ base: doc(ABSORB), ours: bad, theirs: doc(ABSORB) });
  assert.equal(r2.error.code, 'syncLocalBroken');
});

test('CRLF canvas keeps CRLF', () => {
  const base = doc(ABSORB).replace(/\n/g, '\r\n');
  const r = mergeVocab({ base, ours: doc(ABSORB2).replace(/\n/g, '\r\n'), theirs: base });
  assert.equal(r.text.includes('\r\n'), true);
  assert.equal(block(word(r.text, 'absorb')), ABSORB2);
});

test('diffCounts counts what changed locally relative to base', () => {
  const base = doc(ABSORB, ANCHOR, ANGLE);
  const local = doc(ABSORB2, ANGLE, APPLE);
  assert.deepEqual(diffCounts(base, local), { added: 1, removed: 1, changed: 1 });
  assert.deepEqual(diffCounts(base, base), { added: 0, removed: 0, changed: 0 });
});

test('mergeLog unions by id, sorts by ts, keeps unparsable lines once', () => {
  const l = (id, ts) => JSON.stringify({ id, ts, w: 'x', s: 0, g: 3 });
  // 本地是按时间追加的，天然有序
  const ours = `${l('b', 1000)}\n${l('a', 3000)}\n# comment\n`;
  const theirs = `${l('c', 2000)}\n${l('a', 3000)}\n# comment\n# theirs\n`;
  const out = mergeLog(ours, theirs);
  assert.deepEqual(out.trim().split('\n'), [l('b', 1000), l('c', 2000), l('a', 3000), '# comment', '# theirs']);
  // 远端没有新东西时原样返回本地，不触发无谓的重写
  assert.equal(mergeLog(ours, `${l('a', 3000)}\n`), ours);
  // 两边乱序进来也按时间排好
  const shuffled = mergeLog(`${l('a', 3000)}\n${l('b', 1000)}\n`, '');
  assert.equal(shuffled, `${l('b', 1000)}\n${l('a', 3000)}\n`);
  assert.equal(mergeLog('', ''), '');
});

test('the real vocabulary merges with itself cleanly', () => {
  const text = fs.readFileSync(realVocabFile(), 'utf8');
  const r = mergeVocab({ base: text, ours: text, theirs: text });
  assert.equal(r.error, undefined);
  assert.equal(r.text, text);
  assert.deepEqual(r.conflicts, []);
});

// 产出清单（Vocabulary.writing.md，D70）的三方比对：签名 = 档|上次|批注，撞车同样默认取远端。
const W = (word, level, date, note) => serializeWriting([{ word, level, date, note }]);
const wsig = (text) =>
  parseWriting(text)
    .blocks.map((b) => `${b.word}:${b.level ?? '-'}`)
    .join(' ');

test('mergeWriting：谁动过听谁的，两边都动才记撞车', () => {
  const base = W('absorb', 2, '2026-12-01', '配 take in');
  // 只有本机动了（升到 3 档）
  const ours = W('absorb', 3, '2026-12-05', '配 take in');
  const r = mergeWriting({ base, ours, theirs: base });
  assert.equal(r.error, undefined);
  assert.equal(wsig(r.text), 'absorb:3');
  assert.deepEqual(r.conflicts, []);
  // 只有远动了（批注换了一句）
  const theirs = W('absorb', 2, '2026-12-01', '改过的批注');
  const r2 = mergeWriting({ base, ours: base, theirs });
  assert.match(r2.text, /改过的批注/);
  assert.deepEqual(r2.conflicts, []);
  // 两边都动 → 取远端，本机那版进清单
  const r3 = mergeWriting({ base, ours, theirs });
  assert.equal(wsig(r3.text), 'absorb:2');
  assert.equal(r3.conflicts.length, 1);
  assert.equal(r3.conflicts[0].kind, 'writing');
  assert.equal(r3.conflicts[0].word, 'absorb');
  assert.match(r3.conflicts[0].ours, /- 档 3 · 上次 2026-12-05/);
});

test('mergeWriting：两边各自加的段都留下，删词按远端', () => {
  const base = W('absorb', 1, null, null);
  const r = mergeWriting({ base, ours: serializeWriting([{ word: 'absorb', level: 1 }, { word: 'cover', level: 2 }]), theirs: serializeWriting([{ word: 'absorb', level: 1 }, { word: 'anchor', level: 3 }]) });
  assert.equal(wsig(r.text), 'absorb:1 anchor:3 cover:2');
  assert.deepEqual(r.conflicts, []);
  // 远端删了 absorb、本机没动它 → 照删
  const gone = mergeWriting({ base, ours: base, theirs: '' });
  assert.equal(gone.text, '');
  assert.deepEqual(gone.conflicts, []);
  // 远端删了、本机改了 → 记一笔再删
  const clash = mergeWriting({ base, ours: W('absorb', 3, '2026-12-06', null), theirs: '' });
  assert.equal(clash.text, '');
  assert.equal(clash.conflicts.length, 1);
});

test('mergeWriting：认不出来的行整份拒合并，段序稳定可往返', () => {
  const broken = '## absorb\n\n- 档 9 · 上次 2026-12-01\n';
  assert.equal(mergeWriting({ base: '', ours: broken, theirs: '' }).error.code, 'syncLocalBroken');
  assert.equal(mergeWriting({ base: '', ours: '', theirs: broken }).error.code, 'syncBadRemote');
  const text = W('zebra', 2, '2026-12-02', 'note') + '\n' + W('absorb', 1, null, null);
  const r = mergeWriting({ base: text, ours: text, theirs: text });
  assert.equal(wsig(r.text), 'absorb:1 zebra:2', '按词头排好，往返不涨内容');
  assert.equal(mergeWriting({ base: r.text, ours: r.text, theirs: r.text }).text, r.text);
});
