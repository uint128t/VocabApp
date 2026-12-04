import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSync, LOG_NAME, VOCAB_NAME, WRITING_NAME } from '../sync.js';
import { createStore } from '../store.js';
import { createStateFile } from '../state-file.js';
import { fakeGitHub } from './fake-github.js';

// 编排与传输的测试：远端是一个内存版假 GitHub（git data API 那六个端点），
// 可以注入「PATCH 回 422 且别的设备已经推了」「401」「fetch 抛」「读文件时本地被改」。

const FIXTURE = '### A\n\n- absorb\n  - [ ] #B1 - take in - Plants absorb water.\n\n### B\n\n- ballpoint\n  - [ ] #B1 - a pen - This ballpoint leaks.\n';
const withAngle = FIXTURE.replace('- absorb', '- angle\n  - [ ] #A2 - the space between two lines - The angle was 45 degrees.\n\n- absorb');
const withCover = `${FIXTURE}\n### C\n\n- cover\n  - [ ] #B2 - include - The book covers love.\n`;
const absorbChecked = FIXTURE.replace('  - [ ] #B1 - take in', '  - [x] #B1 - take in');
const absorbEdited = FIXTURE.replace('#B1 - take in - Plants absorb water.', '#B2 - soak up - The cloth absorbed the spill.');
const absorbEditedDifferently = FIXTURE.replace('#B1 - take in - Plants absorb water.', '#B1 - take in - The paper absorbed the ink.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 机器忙的时候一轮要跑几十毫秒，写死 sleep 会把时序写进断言里；等到条件出现为止
const until = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(10);
  }
  return false;
};

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function setup({ vocab = FIXTURE, log = '', writing = '', enabled = true, missingFile = false, fake = fakeGitHub({ withBranch: false }), debounceMs = 10, pollMs = 3_600_000, startupDelayMs = 3000, now = () => new Date() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocab-sync-'));
  dirs.push(dir);
  const file = path.join(dir, 'Vocabulary.md');
  if (!missingFile) fs.writeFileSync(file, vocab);
  const logPath = path.join(dir, LOG_NAME);
  if (log) fs.writeFileSync(logPath, log);
  const writingPath = path.join(dir, WRITING_NAME);
  if (writing) fs.writeFileSync(writingPath, writing);
  const backupDir = path.join(dir, 'backups');
  const store = createStore({ file, backupDir });
  const writingStore = createStore({ file: writingPath, backupDir });
  const stateFile = createStateFile({ file: path.join(dir, 'sync.json') });
  const cfg = { enabled, repo: 'me/vocab-data', branch: 'main', keyName: 'GITHUB' };
  let tok = 'ghp_test';
  const sync = createSync({
    store,
    logFile: logPath,
    writingFile: writingPath,
    writeWriting: (text) => writingStore.writeWithBackup(text).backup,
    readBackup: (name) => (fs.existsSync(path.join(backupDir, path.basename(String(name)))) ? fs.readFileSync(path.join(backupDir, path.basename(String(name))), 'utf8') : null),
    settings: () => cfg,
    token: () => tok,
    stateFile,
    fetchImpl: fake.fetchImpl,
    device: 'test',
    debounceMs,
    pollMs,
    startupDelayMs,
    now,
  });
  return {
    dir,
    file,
    logPath,
    writingPath,
    store,
    stateFile,
    cfg,
    sync,
    fake,
    setToken: (t) => {
      tok = t;
    },
    read: () => fs.readFileSync(file, 'utf8'),
    readLog: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''),
    readWriting: () => (fs.existsSync(writingPath) ? fs.readFileSync(writingPath, 'utf8') : ''),
    write: (t) => fs.writeFileSync(file, t),
    writeWritingFile: (t) => fs.writeFileSync(writingPath, t),
    backups: () => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')).length : 0),
  };
}

test('empty repository: the first run pushes local as the initial commit and creates the branch', async () => {
  const fake = fakeGitHub({ withBranch: false });
  const t = setup({ fake });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.running, false, '这一轮的结果里不该还带着「还在跑」');
  assert.ok(fake.branch);
  assert.equal(fake.files()[VOCAB_NAME], FIXTURE);
  assert.equal(fake.files()[LOG_NAME], '');
  assert.ok(t.fake.calls.some((c) => c.m === 'POST' && c.p === '/git/refs'));
  assert.ok(!t.fake.calls.some((c) => c.m === 'PATCH'));
  assert.equal(r.head, fake.branch);
  assert.equal(r.dirty, false);
});

test('nothing to do costs exactly one request', async () => {
  const t = setup();
  await t.sync.run();
  const before = t.fake.calls.length;
  const r = await t.sync.run();
  assert.equal(t.fake.calls.length - before, 1);
  assert.equal(t.fake.calls.at(-1).p, '/git/ref/heads/main');
  assert.equal(r.lastResult, 'ok');
});

test('local-only change is pushed; remote-only change is pulled with a backup', async () => {
  const t = setup();
  await t.sync.run();
  const head0 = t.fake.branch;
  t.write(withAngle);
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.lastApplied, null, '只是把自己推上去，本机内容没动');
  assert.notEqual(t.fake.branch, head0);
  assert.equal(t.fake.files()[VOCAB_NAME], withAngle);
  assert.equal(r.dirty, false);
  assert.equal(t.backups(), 0);

  t.fake.put({ [VOCAB_NAME]: withAngle.replace('- ballpoint\n', '- ballpoint\n  - [ ] #B2 - a small room - They waited in the ballpoint lobby.\n') });
  const r2 = await t.sync.run();
  assert.equal(r2.lastResult, 'ok');
  assert.ok(r2.lastApplied, '远端那一版落到了本机');
  assert.ok(t.read().includes('#B2 - a small room'));
  assert.equal(t.backups(), 1);
  assert.equal(t.stateFile.read().head, t.fake.branch);
});

test('disjoint changes on both sides merge into one commit carrying both files', async () => {
  const t = setup({ log: '' });
  await t.sync.run();
  t.write(withAngle);
  await t.sync.appendLog({ id: 'r1', ts: 1000, w: 'absorb', s: 0, g: 3 });
  t.fake.put({ [VOCAB_NAME]: withCover, [LOG_NAME]: `${JSON.stringify({ id: 'r0', ts: 500, w: 'ballpoint', s: 0, g: 3 })}\n` });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  const local = t.read();
  assert.ok(local.includes('- angle'));
  assert.ok(local.includes('- cover'));
  assert.deepEqual(t.readLog().trim().split('\n').map((l) => JSON.parse(l).id), ['r0', 'r1']);
  assert.equal(t.fake.files()[VOCAB_NAME], local);
  assert.equal(t.fake.files()[LOG_NAME], t.readLog());
  const patches = t.fake.calls.filter((c) => c.m === 'PATCH');
  assert.equal(patches.length, 1);
  assert.ok(t.fake.calls.some((c) => c.m === 'POST' && c.p === '/git/commits' && c.body.message.includes('词表 +1/−0/~0') && c.body.message.includes('评分 +1')));
  assert.equal(r.dirty, false);
});

test('撞车默认按远端解决：本机换成远端那一版，覆盖前留的备份可按词取回', async () => {
  const t = setup();
  await t.sync.run();
  t.write(absorbEdited);
  t.fake.put({ [VOCAB_NAME]: absorbEditedDifferently, [LOG_NAME]: '' });
  const r = await t.sync.run();
  // D70：撞车不再拦推送，也不再把界面停在「先拍板」
  assert.equal(r.lastResult, 'ok');
  assert.deepEqual(r.conflicts, []);
  assert.equal(r.resolved, 1);
  assert.ok(t.read().includes('absorbed the ink'), '本机落下的是远端那一版');
  assert.ok(!t.read().includes('soak up'));
  assert.equal(t.fake.files()[VOCAB_NAME], t.read());
  assert.equal(r.recovered.length, 1);
  assert.equal(r.recovered[0].word, 'absorb');
  assert.equal(r.recovered[0].file, VOCAB_NAME);
  assert.ok(r.recovered[0].backup, '覆盖前那份备份的名字记进状态');
  assert.ok(t.backups() >= 1);

  // 取回：从备份里把这个词挖回来，再推上去让两台设备一致
  const back = await t.sync.takeBack({ word: 'absorb' });
  assert.equal(back.lastResult, 'ok');
  assert.ok(t.read().includes('soak up'));
  assert.equal(t.fake.files()[VOCAB_NAME], t.read());
  assert.deepEqual(back.recovered, [], '取回过的记录不再列出来');

  // 备份被轮换掉了：说清楚取不回，不拿别的版本糊弄
  const t2 = setup();
  await t2.sync.run();
  t2.write(absorbEdited);
  t2.fake.put({ [VOCAB_NAME]: absorbEditedDifferently, [LOG_NAME]: '' });
  const r2 = await t2.sync.run();
  const name = r2.recovered[0].backup;
  fs.renameSync(path.join(t2.dir, 'backups', name), path.join(t2.dir, 'backups', `${name}.moved`));
  await assert.rejects(() => t2.sync.takeBack({ word: 'absorb' }), (e) => e.code === 'backupGone');
  assert.ok(t2.read().includes('absorbed the ink'), '取回失败就不动盘');
});

test('一次撞车多到像远端被整份重写：先停下来问一次，本机一个字节都不动', async () => {
  const t = setup();
  await t.sync.run();
  const ours = FIXTURE.replace('take in - Plants absorb water.', 'take in - Ours absorb.')
    .replace('a pen - This ballpoint leaks.', 'a pen - Ours ballpoint.');
  const theirs = FIXTURE.replace('take in - Plants absorb water.', 'take in - Theirs absorb.')
    .replace('a pen - This ballpoint leaks.', 'a pen - Theirs ballpoint.');
  t.write(ours);
  t.fake.put({ [VOCAB_NAME]: theirs, [LOG_NAME]: '' });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'conflicts');
  assert.equal(r.conflicts.length, 2, '两个词的档位都不对付');
  assert.equal(r.resolved, 0);
  assert.equal(t.read(), ours, '护栏拦下来时本机原样不动');
  assert.equal(t.fake.files()[VOCAB_NAME], theirs);
  assert.equal(t.fake.calls.filter((c) => c.m === 'PATCH').length, 0, '也没往远端推');
  // 再自动跑一轮还是停在这儿
  assert.equal((await t.sync.run()).lastResult, 'conflicts');
  // 拍板之后照默认口径做完
  const after = await t.sync.run({ force: true });
  assert.equal(after.lastResult, 'ok');
  assert.ok(t.read().includes('Theirs absorb.'));
  assert.ok(t.read().includes('Theirs ballpoint'));
  assert.equal(after.recovered.length, 2);
  assert.deepEqual(after.conflicts, []);
});

test('本机删了、远端改了那个词：按远端留下，取回就是把删除还回去', async () => {
  const t = setup();
  await t.sync.run();
  t.write(FIXTURE.replace('- absorb\n  - [ ] #B1 - take in - Plants absorb water.\n\n', ''));
  t.fake.put({ [VOCAB_NAME]: absorbEdited, [LOG_NAME]: '' });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.resolved, 1);
  assert.ok(t.read().includes('soak up'), '远端那一版留在本机');
  const back = await t.sync.takeBack({ word: 'absorb' });
  assert.equal(back.lastResult, 'ok');
  assert.equal(t.read().includes('- absorb'), false, '备份里没有这个词 → 取回就是把它删掉');
  assert.equal(t.fake.files()[VOCAB_NAME], t.read());
});

test('远端删了某个词而本机没动它：直接采用删除，不算撞车', async () => {
  const t = setup({ vocab: withAngle });
  await t.sync.run();
  const remoteDeleted = withAngle.replace('- angle\n  - [ ] #A2 - the space between two lines - The angle was 45 degrees.\n\n', '');
  t.fake.put({ [VOCAB_NAME]: remoteDeleted, [LOG_NAME]: '' });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.resolved, 0);
  assert.equal(t.read().includes('- angle'), false);
});

test('产出清单也进这一轮：远端没这份文件时本机那版原样推上去', async () => {
  const writing = '## absorb\n\n- 档 2 · 上次 2026-12-01\n';
  const t = setup({ writing });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(t.fake.files()[WRITING_NAME], writing);
  assert.ok(t.fake.calls.some((c) => c.m === 'POST' && c.p === '/git/commits' && c.body.message.includes('产出 +1')));
});

test('产出清单撞车同样按远端，取回写的是第三个文件', async () => {
  const t = setup({ writing: '## absorb\n\n- 档 3 · 上次 2026-12-05\n' });
  await t.sync.run();
  t.fake.put({ [VOCAB_NAME]: FIXTURE, [LOG_NAME]: '', [WRITING_NAME]: '## absorb\n\n- 档 1 · 上次 2026-11-20\n- 批注：远端补的\n' });
  t.writeWritingFile('## absorb\n\n- 档 3 · 上次 2026-12-06\n');
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.resolved, 1);
  assert.equal(t.readWriting(), '## absorb\n- 档 1 · 上次 2026-11-20\n- 批注：远端补的\n', '整份按工具的规范格式重写：词头与它的行之间不空行');
  assert.equal(r.recovered[0].file, WRITING_NAME);
  assert.ok(r.recovered[0].backup.startsWith('Vocabulary.writing.'), '备份用的是产出清单自己的前缀');
  const back = await t.sync.takeBack({ word: 'absorb', file: WRITING_NAME });
  assert.equal(back.lastResult, 'ok');
  assert.equal(t.readWriting(), '## absorb\n- 档 3 · 上次 2026-12-06\n');
  assert.equal(t.fake.files()[WRITING_NAME], t.readWriting());
});

test('losing the ref race refetches, merges the winner, and retries', async () => {
  const t = setup();
  await t.sync.run();
  t.write(withAngle);
  t.fake.hooks.failPatch = 1;
  t.fake.hooks.raceFiles = { [VOCAB_NAME]: withCover, [LOG_NAME]: '' };
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.attempt, 2);
  assert.ok(t.read().includes('- angle'));
  assert.ok(t.read().includes('- cover'));
  assert.equal(t.fake.files()[VOCAB_NAME], t.read());
});

// D72：GitHub 的 403 有两种——密钥真没权限，与次级限流（带 retry-after，秒级就恢复）。
// 后者报成「这把密钥没有这个仓库的权限」会把人支去重配 PAT。
test('次级限流的 403 报成「等一会儿」，不支人去重配密钥', async () => {
  const t = setup();
  t.fake.hooks.status = { status: 403, body: { message: 'secondary rate limit' }, headers: { 'retry-after': '45' } };
  const r = await t.sync.run();
  assert.equal(r.lastError.code, 'syncRateLimited');
  assert.match(r.lastError.message, /分钟后再同步/);
  assert.equal(t.read(), FIXTURE, '这一轮本机一个字节都不该动');

  const t2 = setup();
  t2.fake.hooks.status = { status: 403, body: { message: 'Resource not accessible by personal access token' } };
  const r2 = await t2.sync.run();
  assert.equal(r2.lastError.code, 'syncUnauthorized', '没有 retry-after 的 403 才是密钥没权限');
});

// D72：分支在这一刻被别处删掉时 GitHub 回 404，不是 422——那也是撞车，该重试而不是罢工。
test('更新分支撞上 404 也按撞车重试', async () => {
  const t = setup();
  await t.sync.run();
  t.write(withAngle);
  t.fake.hooks.patchStatus = 404;
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.attempt, 2, '第一轮 PATCH 撞 404，重试那一轮才落');
  assert.ok(t.read().includes('- angle'));
});

test('losing the branch-creation race retries and lands on the first-sync gate', async () => {
  const fake = fakeGitHub({ withBranch: false });
  fake.hooks.failCreateRef = 1;  fake.hooks.raceFiles = { [VOCAB_NAME]: withCover, [LOG_NAME]: '' };
  const t = setup({ fake, vocab: withAngle });
  const r = await t.sync.run();
  assert.equal(r.attempt, 2);
  // 第二趟读到别人刚建好的分支：本机没有 base，按首次同步问一次，本地一个字都不动
  assert.equal(r.lastResult, 'firstChoice');
  assert.equal(t.read(), withAngle);
  assert.equal(t.fake.files()[VOCAB_NAME], withCover);

  const merged = await t.sync.run({ first: 'merge' });
  assert.equal(merged.lastResult, 'ok');
  assert.ok(t.read().includes('- cover'));
  assert.ok(t.read().includes('- angle'));
  assert.equal(t.fake.files()[VOCAB_NAME], t.read());
});

test('a branch that exists without the vocabulary is treated as a first push', async () => {
  const fake = fakeGitHub({ withBranch: true, files: { 'README.md': '# vocab\n' } });
  const t = setup({ fake });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(fake.files()[VOCAB_NAME], FIXTURE);
  assert.equal(fake.files()['README.md'], '# vocab\n');
  assert.equal(fake.files()[LOG_NAME], '');
});

test('401 and network failures are reported and leave local files alone', async () => {
  const t = setup();
  t.fake.hooks.status = { status: 401 };
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'error');
  assert.equal(r.lastError.code, 'syncUnauthorized');
  assert.equal(t.read(), FIXTURE);

  const t2 = setup({ fake: { ...fakeGitHub(), fetchImpl: async () => { throw new Error('ECONNRESET'); } } });
  const r2 = await t2.sync.run();
  assert.equal(r2.lastError.code, 'syncOffline');
  assert.equal(t2.read(), FIXTURE);

  const t3 = setup();
  t3.setToken('');
  const r3 = await t3.sync.run();
  assert.equal(r3.lastError.code, 'syncUnauthorized');
  assert.equal(t3.fake.calls.length, 0);
});

test('a local edit made during the sync is not lost', async () => {
  const t = setup();
  await t.sync.run();
  let fired = false;
  t.fake.hooks.onReadFiles = () => {
    if (fired) return;
    fired = true;
    t.write(absorbChecked);
  };
  t.fake.put({ [VOCAB_NAME]: withCover });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.equal(r.attempt, 2);
  const local = t.read();
  assert.ok(local.includes('[x] #B1 - take in'));
  assert.ok(local.includes('- cover'));
  assert.equal(t.fake.files()[VOCAB_NAME], local);
});

test('a rating appended during the sync survives the log union', async () => {
  const t = setup();
  await t.sync.run();
  let fired = false;
  t.fake.hooks.onReadFiles = () => {
    if (fired) return;
    fired = true;
    fs.appendFileSync(t.logPath, `${JSON.stringify({ id: 'late', ts: 9000, w: 'x', s: 0, g: 2 })}\n`);
  };
  t.fake.put({ [VOCAB_NAME]: FIXTURE, [LOG_NAME]: `${JSON.stringify({ id: 'remote', ts: 1000, w: 'y', s: 0, g: 3 })}\n` });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'ok');
  assert.deepEqual(t.readLog().trim().split('\n').map((l) => JSON.parse(l).id), ['remote', 'late']);
  // 合并后本地比远端多一条（late）→ 这次同步顺手推上去
  assert.equal(t.fake.files()[LOG_NAME], t.readLog());
});

test('touch only schedules when local differs from base, and coalesces', async () => {
  const t = setup();
  await t.sync.run();
  const before = t.fake.calls.length;
  t.sync.touch();
  await sleep(40);
  assert.equal(t.fake.calls.length, before);

  t.write(withAngle);
  for (let i = 0; i < 5; i++) t.sync.touch();
  await sleep(60);
  const runs = t.fake.calls.slice(before).filter((c) => c.p === '/git/ref/heads/main').length;
  assert.equal(runs, 1);
  assert.equal(t.fake.files()[VOCAB_NAME], withAngle);
});

test('start 先跑启动同步、之后按 pollMs 兜底，stop 之后彻底安静', async () => {
  const fake = fakeGitHub({ withBranch: false });
  const t = setup({ fake, startupDelayMs: 5, pollMs: 15 });
  assert.equal(fake.calls.length, 0);
  t.sync.start();
  assert.ok(await until(() => fake.calls.some((c) => c.m === 'POST' && c.p === '/git/refs')), '启动那一趟把分支建了');
  assert.ok(await until(() => fake.calls.filter((c) => c.p === '/git/ref/heads/main').length >= 2), '兜底轮次接着来');
  t.sync.stop();
  const after = fake.calls.length;
  await sleep(50);
  assert.equal(fake.calls.length, after);
});

test('stop 也取消还没到点的启动那一趟', async () => {
  const fake = fakeGitHub({ withBranch: false });
  const t = setup({ fake, startupDelayMs: 20, pollMs: 3_600_000 });
  t.sync.start();
  t.sync.stop();
  await sleep(60);
  assert.equal(fake.calls.length, 0, '关掉之后启动那一趟不该再发');
});

test('没开同步时兜底轮次一个请求都不发，开了之后才跑', async () => {
  const fake = fakeGitHub({ withBranch: true, files: { [VOCAB_NAME]: FIXTURE, [LOG_NAME]: '' } });
  const t = setup({ fake, enabled: false, startupDelayMs: 2, pollMs: 10 });
  t.sync.start();
  await sleep(60);
  assert.equal(fake.calls.length, 0);
  t.cfg.enabled = true;
  assert.ok(await until(() => fake.calls.some((c) => c.p === '/git/ref/heads/main')), '开了就该兜上');
  t.sync.stop();
});

test('失败之后自动轮次退避，手动那一趟不受管；成功一次就清零', async () => {
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const fake = fakeGitHub({ withBranch: true, files: { [VOCAB_NAME]: FIXTURE, [LOG_NAME]: '' } });
  const t = setup({ fake, startupDelayMs: 3_600_000, pollMs: 10, now: () => new Date(clock) });
  fake.hooks.status = { status: 401, body: { message: 'Bad credentials' } };

  const first = await t.sync.run({ reason: 'manual' });
  assert.equal(first.lastResult, 'error');
  assert.equal(first.lastError.code, 'syncUnauthorized');
  const s1 = t.stateFile.read();
  assert.equal(s1.attempts, 1, '失败计数进状态文件');
  assert.equal(Date.parse(first.nextTry) - Date.parse(first.lastError.at), 60_000, '状态里给出下一趟大概什么时候');

  t.sync.start();
  await sleep(60);
  const gated = fake.calls.length;
  assert.ok(gated > 0, '退避之前总归发过');
  await sleep(80);
  assert.equal(fake.calls.length, gated, '1 分钟窗口内兜底轮次该按住');

  clock += 61_000;
  assert.ok(await until(() => fake.calls.length > gated), '窗口一过就恢复');
  t.sync.stop();

  // 修好密钥：手动那一趟即便还在窗口里也照发，成功一次 attempts 就归零
  fake.hooks.status = null;
  clock += 1_000;
  const fixed = await t.sync.run({ reason: 'manual', first: 'remote' });
  assert.equal(fixed.lastResult, 'ok');
  assert.equal(t.stateFile.read().attempts, 0);
});

test('词表文件不见了，报的是同步这一族的错，不是裸 ENOENT', async () => {
  const fake = fakeGitHub({ withBranch: true, files: { [VOCAB_NAME]: FIXTURE, [LOG_NAME]: '' } });
  const t = setup({ fake, missingFile: true });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'error');
  assert.equal(r.lastError.code, 'syncLocalBroken');
  assert.match(r.lastError.message, /本机词表读不出来/);
  assert.equal(r.localOk, false);
  assert.equal(fake.calls.length, 0, '读本机就失败了，一个远端请求都不该发');
});

test('first sync with a populated remote asks before touching anything', async () => {
  const fake = fakeGitHub({ files: { [VOCAB_NAME]: withCover, [LOG_NAME]: '' } });
  const t = setup({ fake, vocab: withAngle });
  const r = await t.sync.run();
  assert.equal(r.lastResult, 'firstChoice');
  assert.equal(t.read(), withAngle);
  assert.equal(fake.files()[VOCAB_NAME], withCover);

  const adopted = await t.sync.run({ first: 'remote' });
  assert.equal(adopted.lastResult, 'ok');
  assert.equal(t.read(), withCover);
  assert.equal(t.backups(), 1);

  const fake2 = fakeGitHub({ files: { [VOCAB_NAME]: withCover, [LOG_NAME]: '' } });
  const t2 = setup({ fake: fake2, vocab: withAngle });
  const pushed = await t2.sync.run({ first: 'local' });
  assert.equal(pushed.lastResult, 'ok');
  assert.equal(fake2.files()[VOCAB_NAME], withAngle);

  const fake3 = fakeGitHub({ files: { [VOCAB_NAME]: withCover, [LOG_NAME]: '' } });
  const t3 = setup({ fake: fake3, vocab: withAngle });
  const merged = await t3.sync.run({ first: 'merge' });
  assert.equal(merged.lastResult, 'ok');
  assert.ok(t3.read().includes('- angle'));
  assert.ok(t3.read().includes('- cover'));
  assert.equal(fake3.files()[VOCAB_NAME], t3.read());
});

test('没开同步就一件事都不做', async () => {
  const t = setup({ enabled: false });
  const r = await t.sync.run();
  assert.equal(r.reason, 'disabled');
  assert.equal(t.fake.calls.length, 0);
  assert.equal(r.enabled, false);
  // touch 也不该排上任何一轮
  t.sync.touch();
  assert.equal(t.fake.calls.length, 0);
});
