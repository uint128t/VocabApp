import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../server.js';
import { createStore } from '../store.js';
import { createStateFile } from '../state-file.js';
import { createSettings } from '../settings.js';
import { LOG_NAME, WRITING_NAME } from '../sync.js';

// D70 的两条流各有一套账：工作日读词表 + 复习日志算再认，周末读产出清单算练习。
// 这里把时钟钉死，好让「今天该见哪几个词」在测试里是可复现的。
const FIXTURE = [
  '### A',
  '',
  '- absorb',
  '  - [x] #B1 - take in - Plants absorb water through their roots.',
  '',
  '### B',
  '',
  '- ballpoint',
  '  - [ ] #B1 - a pen with a metal ball tip - This ballpoint leaks.',
  '',
  '### C',
  '',
  '- crumble',
  '  - [x] #B2 - break into small pieces - The wall crumbled.',
  '  - [ ] #C1 - lose power or support - Their lead crumbled.',
  '',
  '### D',
  '',
  '- diligence',
  '  - [ ] #C1 - careful persistent work - She worked with diligence.',
  '',
].join('\n');

const WEDNESDAY = Date.parse('2026-12-02T13:00:00');
const SATURDAY = Date.parse('2026-12-05T13:00:00');
const DAY = 86_400_000;

const dirs = [];
const servers = [];
after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const fakeCefr = () => ({
  lookup: () => ({ level: 'B1', source: 'cefrj', label: 'CEFR-J' }),
  describe: (word) => ({ word, levels: [{ source: 'CEFR-J', pos: null, level: 'B1' }], related: [], frequencyRank: null, outside: false }),
  trace: (word) => ({ word, tiers: [], lemma: [], root: [], rank: null, band: null }),
  sources: () => ({ cefrj: 'x', bands: [] }),
});

const produceAi = (results) => ({
  produceEntry: async (items) => ({ results: items.map((it, i) => (typeof results === 'function' ? results(it, i) : results[i] ?? null)) }),
  usage: () => ({ calls: 1, prompt: 10, completion: 5, reasoning: 0 }),
});

async function start(content = FIXTURE, { ai = null, at = WEDNESDAY, writingText = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocab-today-'));
  dirs.push(dir);
  const file = path.join(dir, 'Vocabulary.md');
  fs.writeFileSync(file, content);
  if (writingText !== null) fs.writeFileSync(path.join(dir, WRITING_NAME), writingText, 'utf8');
  const config = { dir, settingsFile: path.join(dir, 'settings.json'), stateDir: path.join(dir, 'state'), envFile: path.join(dir, '.env'), readKeys: () => ({}) };
  const settings = createSettings({ stateFile: createStateFile({ file: config.settingsFile }), keyNames: () => [] });
  settings.patch({ vocabFile: file });
  const store = createStore({ file: () => settings.get().settings.vocabFile, backupDir: path.join(dir, 'backups') });
  const server = createApp({ store, ai, cefr: fakeCefr(), config, settingsStore: settings, clock: () => at });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    dir,
    base,
    at,
    logFile: path.join(dir, LOG_NAME),
    writingFile: path.join(dir, WRITING_NAME),
    readFile: () => fs.readFileSync(file, 'utf8'),
    readLog: () => (fs.existsSync(path.join(dir, LOG_NAME)) ? fs.readFileSync(path.join(dir, LOG_NAME), 'utf8') : ''),
    readWriting: () => (fs.existsSync(path.join(dir, WRITING_NAME)) ? fs.readFileSync(path.join(dir, WRITING_NAME), 'utf8') : ''),
    seedLog: (rows) => fs.writeFileSync(path.join(dir, LOG_NAME), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8'),
  };
}

const get = async (base, p) => {
  const res = await fetch(`${base}${p}`);
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const backupFiles = (dir) => {
  const box = path.join(dir, 'backups');
  return fs.existsSync(box) ? fs.readdirSync(box).sort() : [];
};
const post = async (base, p, payload = {}) => {
  const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

test('工作日：新词从「还有义项没勾上」的词里抽满，池子不足就全给', async () => {
  const { base } = await start();
  const { status, body } = await get(base, '/api/today');
  assert.equal(status, 200);
  assert.equal(body.day, 'weekday');
  assert.deepEqual(body.newWords.map((w) => w.word), ['ballpoint', 'crumble', 'diligence']);
  assert.equal(body.pool, 3);
  // 抽的是词，进队列的是它全部没勾的义项
  assert.deepEqual(body.newWords.find((w) => w.word === 'crumble').senses.map((s) => s.sense), [1]);
  assert.equal(body.writing.items.length, 0, '工作日不给产出段');
});

test('同一天的两次请求算出同一批新词（两台设备不必互相通信）', async () => {
  const a = await (await start()).base;
  const first = await get(a, '/api/today');
  const second = await get(a, '/api/today');
  assert.deepEqual(first.body.newWords, second.body.newWords);
});

test('到期段：评过的按 dueAt 还，进过队列却没评上的漏网义项并进来', async () => {
  const h = await start();
  h.seedLog([
    { id: 'r1', ts: h.at - 4 * DAY, w: 'ballpoint', s: 0, g: 3 },
    { id: 'r2', ts: h.at - 1 * DAY, w: 'crumble', s: 0, g: 4 },
  ]);
  const { body } = await get(h.base, '/api/today');
  const due = body.due.map((d) => `${d.word}#${d.sense}`);
  assert.ok(due.includes('ballpoint#0'), '四天前评「一般」，间隔 3 天，今天该还');
  assert.ok(due.includes('crumble#1'), 'crumble 进过队列，另一条义项从没评过也没勾 → 漏网，并进到期段');
  assert.equal(body.due.find((d) => d.word === 'crumble').missed, true);
  assert.equal(body.due.find((d) => d.word === 'ballpoint').missed, false);
  assert.ok(!due.includes('crumble#0'), '已勾的义项不再打扰');
  assert.deepEqual(
    body.newWords.map((w) => w.word),
    ['diligence'],
    '评过的词不再当生词推一遍——否则天天见到同一批，评分永远只反映第一次见面',
  );
  assert.equal(body.pool, 1);
});

test('自评合法就追加一行日志，回下一张该见的卡；非法值各归各的码', async () => {
  const h = await start();
  assert.equal((await post(h.base, '/api/srs/rate', { word: 'ballpoint', sense: 0, grade: 9 })).body.error.code, 'badGrade');
  assert.equal((await post(h.base, '/api/srs/rate', { word: 'ballpoint', sense: -1, grade: 3 })).body.error.code, 'badSense');
  assert.equal((await post(h.base, '/api/srs/rate', { word: 'nowhere', sense: 0, grade: 3 })).status, 404);

  const out = await post(h.base, '/api/srs/rate', { word: 'Ballpoint', sense: 0, grade: 4 });
  assert.equal(out.body.ok, true);
  const rows = h.readLog().trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].g, 4);
  assert.equal(rows[0].w, 'ballpoint', '词头按词表里的写法记，不是用户传来的大小写');
  assert.ok(rows[0].id, '每行都得有 id，同步靠它取并集');
  const again = await get(h.base, '/api/today');
  assert.equal(again.body.due.length, 0, '刚评过，7 天后再见');
});

test('可标记掌握：间隔够久且最近一次至少「一般」才列进来，勾上一次写盘一份备份', async () => {
  const h = await start();
  const t = h.at;
  h.seedLog([
    { id: 'a1', ts: t - 20 * DAY, w: 'ballpoint', s: 0, g: 4 },
    { id: 'a2', ts: t - 13 * DAY, w: 'ballpoint', s: 0, g: 4 },
    { id: 'a3', ts: t - 6 * DAY, w: 'ballpoint', s: 0, g: 4 },
    { id: 'b1', ts: t - 6 * DAY, w: 'diligence', s: 0, g: 2 },
  ]);
  const { body } = await get(h.base, '/api/today');
  assert.deepEqual(body.promotions.map((p) => p.word), ['ballpoint']);
  assert.equal(body.counts.promotions, 1);

  const before = h.readFile();
  const out = await post(h.base, '/api/srs/promote', { items: [{ word: 'ballpoint', sense: 0 }] });
  assert.equal(out.body.changed, 1);
  assert.ok(out.body.backup, '写盘要留备份');
  assert.equal(backupFiles(h.dir).length, 1);
  assert.ok(/^  - \[x\] #B1 - a pen with a metal ball tip/m.test(h.readFile()), '勾上了');
  assert.notEqual(h.readFile(), before);
});

test('promote 的清单为空或被别的会话抢先勾上，都不该把词表写坏', async () => {
  const h = await start();
  assert.equal((await post(h.base, '/api/srs/promote', { items: [] })).body.error.code, 'emptyPromotions');
  const ghost = await post(h.base, '/api/srs/promote', { items: [{ word: 'nowhere', sense: 0 }] });
  assert.deepEqual(ghost.body.failed, [{ word: 'nowhere', reason: 'wordNotFound' }]);
  assert.equal(ghost.body.changed, 0);
  assert.equal(ghost.body.backup, null, '什么都没改就不该留备份');
});

test('周末：不抽新词，只给产出段；档 3 的词跳过', async () => {
  const h = await start(FIXTURE, { at: SATURDAY, writingText: '## absorb\n- 档 3 · 上次 2026-12-01\n' });
  const { body } = await get(h.base, '/api/today');
  assert.equal(body.day, 'weekend');
  assert.equal(body.newWords.length, 0, '周末不抽新词');
  assert.deepEqual(body.writing.items.map((i) => i.word), ['crumble'], 'absorb 已经用进过作文，不再占额度');
  const item = body.writing.items[0];
  assert.equal(item.sense, 0, '练的是已勾里档位最高的那条义项（C1 那条没勾，不进产出）');
  assert.equal(item.level, 'B2');
  assert.deepEqual(body.writing.blocks, [{ word: 'absorb', level: 3, date: '2026-12-01', note: null }]);
});

test('产出清单第一次写会新建文件，noop 不产生备份，批注与档位各写各的', async () => {
  const h = await start();
  assert.equal((await post(h.base, '/api/writing/set', { word: 'absorb' })).body.error.code, 'badWriting');
  assert.equal((await post(h.base, '/api/writing/set', { word: 'absorb', level: 9 })).body.error.code, 'badLevel');
  assert.equal((await post(h.base, '/api/writing/set', { word: 'absorb', note: 3 })).body.error.code, 'badNote');

  const first = await post(h.base, '/api/writing/set', { word: 'absorb', level: 2 });
  assert.equal(first.body.ok, true);
  assert.equal(first.body.backup, null, '文件本来不存在，没有旧内容可备份');
  assert.equal(h.readWriting(), '## absorb\n- 档 2 · 上次 2026-12-02\n');

  const same = await post(h.base, '/api/writing/set', { word: 'absorb', level: 2 });
  assert.equal(same.body.backup, null, '同档同天算没变');
  assert.deepEqual(backupFiles(h.dir), [], '没变就不该攒备份');

  const note = await post(h.base, '/api/writing/set', { word: 'absorb', note: 'absorb information' });
  assert.match(note.body.backup, /^Vocabulary\.writing\.\d{4}-/, '备份名跟着文件姓走，不与词表的快照混在一起');
  assert.deepEqual(backupFiles(h.dir), [note.body.backup]);
  assert.match(h.readWriting(), /^## absorb\n- 档 2 · 上次 2026-12-02\n- 批注：absorb information\n$/);
  assert.ok(!/absorb information/.test(h.readFile()), '批注绝不漏进词表');
});

test('产出判定：一次一批送模型，写对的那几个词自动落到 2 档', async () => {
  const seen = [];
  const h = await start(FIXTURE, {
    at: SATURDAY,
    writingText: '## absorb\n- 档 1 · 上次 2026-11-20\n',
    ai: produceAi([
      { word: 'absorb', sense: 0, pass: true, level: 2, reason: '搭配对了', suggestion: 'absorb information 更好' },
      { word: 'crumble', sense: 0, pass: false, level: 1, reason: '词性用反了', suggestion: 'crumble 是不及物' },
    ]),
  });
  const out = await post(h.base, '/api/writing/judge', {
    items: [
      { word: 'absorb', sense: 0, sentence: 'Plants absorb water.' },
      { word: 'crumble', sense: 0, sentence: 'He crumbled the wall.' },
    ],
  });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.results.map((r) => [r.word, r.pass, r.level]), [['absorb', true, 2], ['crumble', false, 1]]);
  assert.equal(out.body.changed, 1);
  assert.ok(out.body.backup.startsWith('Vocabulary.writing.'));
  const blocks = h.readWriting();
  assert.ok(blocks.includes('- 档 2'), '判对就升档');
  assert.ok(!/^- 档 3/m.test(blocks), '工具写不出 3 档');
  assert.equal(out.body.usage.calls, 1);
});

test('产出判定缺参数与没配模型各有说法，模型漏答的那条标 unparsed 交回队列', async () => {
  const h = await start(FIXTURE, { at: SATURDAY, ai: produceAi([null, { word: 'crumble', sense: 0, pass: true, level: 2, reason: '', suggestion: '' }]) });
  assert.equal((await post(h.base, '/api/writing/judge', { items: [] })).body.error.code, 'badItems');
  assert.equal((await post(h.base, '/api/writing/judge', { items: [{ word: 'crumble', sense: 0 }] })).body.error.code, 'badSentence');
  assert.equal((await post(h.base, '/api/writing/judge', { items: [{ word: 'nowhere', sense: 0, sentence: 'x' }] })).status, 404);
  const out = await post(h.base, '/api/writing/judge', {
    items: [
      { word: 'absorb', sense: 0, sentence: 'Plants absorb water.' },
      { word: 'crumble', sense: 0, sentence: 'The wall crumbled.' },
    ],
  });
  assert.equal(out.body.results[0].unparsed, true);
  assert.equal(out.body.results[1].pass, true);
  assert.equal(out.body.changed, 1);

  const bare = await start();
  assert.equal((await post(bare.base, '/api/writing/judge', { items: [{ word: 'absorb', sense: 0, sentence: 'x' }] })).body.error.code, 'aiUnavailable');
});

test('词表读不动时今日账直接报错，不给半份数字', async () => {
  const broken = '### A\n\n- absorb\n  - [x] #B1 - a - A.\n\n- absorb\n  - [ ] #B1 - b - B.\n';
  const h = await start(broken);
  const out = await get(h.base, '/api/today');
  assert.equal(out.status, 500);
  assert.equal(out.body.error.code, 'parseErrors');
});

test('产出清单被手写坏了：读的时候报数，写的时候拒绝', async () => {
  const h = await start(FIXTURE, { writingText: '## absorb\n- 看不懂的一行\n' });
  const { body } = await get(h.base, '/api/today');
  assert.equal(body.writing.errors, 1);
  const out = await post(h.base, '/api/writing/set', { word: 'crumble', level: 1 });
  assert.equal(out.body.error.code, 'writingBroken');
});
