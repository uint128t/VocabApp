import realFs from 'node:fs';
import path from 'node:path';

import { applyEdits, parse, planDeleteEntry, planInsertEntry, planSetEntry, sortKey } from './vocab.js';

// 双端同步（D68）：远端是一个 GitHub 私有仓库，本地不建 .git。每次同步 = 拉远端 → 三方合并 →
// 推一个 commit。这个文件分三层：合并（纯函数，mergeVocab / mergeLog）、传输（createGitHub，
// 只走 GitHub 的 git data API）、编排（createSync，状态文件 + 写盘 + 触发）。
export const VOCAB_NAME = 'Vocabulary.md';
export const LOG_NAME = 'Vocabulary.srs.log';
export const WRITING_NAME = 'Vocabulary.writing.md';

const syncError = (code, message, details) => {
  const e = new Error(message);
  e.code = code;
  if (details) e.details = details;
  return e;
};

const linesOf = (text) => String(text ?? '').split(/\r?\n/).filter((l) => l.trim() !== '');

// ---------------------------------------------------------------------------
// 复习日志：一行一个 JSON（带 id 与 ts），只追加。既然只追加，合并就没有「谁删了」这一说，
// 也不需要共同祖先——两边取并集、按时间排；解析不了的行原样保留在末尾（按整行去重）。
// ---------------------------------------------------------------------------
export function mergeLog(ours, theirs) {
  const entries = new Map();
  const raw = [];
  const seenRaw = new Set();
  let order = 0;
  for (const line of [...linesOf(ours), ...linesOf(theirs)]) {
    let key = null;
    let ts = 0;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object' && typeof o.id === 'string') {
        key = o.id;
        ts = typeof o.ts === 'number' ? o.ts : Date.parse(o.ts) || 0;
      }
    } catch {}
    if (key !== null) {
      if (!entries.has(key)) entries.set(key, { ts, line, order: order++ });
      continue;
    }
    if (!seenRaw.has(line)) {
      seenRaw.add(line);
      raw.push({ line, order: order++ });
    }
  }
  const sorted = [...entries.values()].sort((a, b) => a.ts - b.ts || a.order - b.order).map((e) => e.line);
  const rawLines = raw.sort((a, b) => a.order - b.order).map((e) => e.line);
  const out = [...sorted, ...rawLines];
  return out.length ? `${out.join('\n')}\n` : '';
}

// ---------------------------------------------------------------------------
// 词表：按词头做三方合并。内容 = 主行 + 义项行的整块；匹配按小写词头（与 parse 的重复判定同口径）。
// 画布是远端文本，本地的词条改动逐条打上去——不走全量序列化（D4），远端里解析器不认识的行原样保留；
// 每条改动都在滚动文本上现算（D57：多条编辑对同一快照算锚点会互相挤位）。
// ---------------------------------------------------------------------------
const blockOf = (e) => (e ? [e.raw, ...e.childLines].join('\n') : null);
const indexBy = (parsed) => {
  const m = new Map();
  for (const e of parsed.entries) m.set(e.word.toLowerCase(), e);
  return m;
};
const conflictOf = (head, b, o, t) => ({
  kind: 'word',
  word: head.word,
  base: blockOf(b),
  ours: blockOf(o),
  theirs: blockOf(t),
});

// 不属于任何词条、也不是空行和章节标题的行（注释之类），连同它跟在哪个词条后面。
function strayLines(text, parsed) {
  const lines = String(text ?? '').split(/\r?\n/);
  const entries = [...parsed.entries].sort((a, b) => a.lineEnd - b.lineEnd);
  const out = [];
  let last = null;
  let ei = 0;
  for (let i = 0; i < lines.length; i++) {
    while (ei < entries.length && entries[ei].lineEnd < i) last = entries[ei++];
    const cur = entries[ei];
    if (cur && i >= cur.lineStart) continue;
    const raw = lines[i];
    if (raw.trim() === '' || /^### /.test(raw)) continue;
    out.push({ line: raw, after: last ? last.word.toLowerCase() : null });
  }
  return out;
}

// 本地相对 base 对非词条行的增删：删掉的从画布里拿掉，新加的放回它原来跟着的词条后面（找不到就跟在末尾）。
function carryStray(text, baseStray, oursStray) {
  const countIn = (list, line) => list.reduce((n, u) => n + (u.line === line ? 1 : 0), 0);
  const removed = [];
  const seen = new Map();
  for (const u of baseStray) {
    const n = (seen.get(u.line) || 0) + 1;
    seen.set(u.line, n);
    if (n > countIn(oursStray, u.line)) removed.push(u.line);
  }
  const added = [];
  seen.clear();
  for (const u of oursStray) {
    const n = (seen.get(u.line) || 0) + 1;
    seen.set(u.line, n);
    if (n > countIn(baseStray, u.line)) added.push(u);
  }
  if (!removed.length && !added.length) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  for (const line of removed) {
    const i = lines.indexOf(line);
    if (i >= 0) lines.splice(i, 1);
  }
  for (const u of added) {
    let at;
    if (!u.after) at = 0;
    else {
      const e = parse(lines.join('\n')).entries.find((x) => x.word.toLowerCase() === u.after);
      // 词条后面紧跟的空行是它自己的，注释放在空行之后，别挤在词条和空行中间
      at = e ? e.lineEnd + 1 + (lines[e.lineEnd + 1] === '' ? 1 : 0) : lines.length - (lines[lines.length - 1] === '' ? 1 : 0);
    }
    lines.splice(at, 0, u.line);
  }
  return lines.join(eol);
}

export function mergeVocab({ base, ours, theirs }) {
  const textB = base ?? '';
  const textO = ours ?? '';
  const textT = theirs ?? '';
  const pb = parse(textB);
  const po = parse(textO);
  const pt = parse(textT);
  if (pt.errors.length) return { error: { code: 'syncBadRemote', message: '远端词表解析不过，未合并', details: pt.errors.slice(0, 20) } };
  if (po.errors.length) return { error: { code: 'syncLocalBroken', message: '本机词表解析不过，先修好再同步', details: po.errors.slice(0, 20) } };

  const B = indexBy(pb);
  const O = indexBy(po);
  const T = indexBy(pt);
  const block = (m, k) => blockOf(m.get(k));
  const keys = [...new Set([...B.keys(), ...O.keys(), ...T.keys()])];
  const ops = [];
  const conflicts = [];
  const changes = { added: 0, removed: 0, changed: 0 };
  const expected = new Set();

  for (const k of keys) {
    const b = block(B, k);
    const o = block(O, k);
    const t = block(T, k);
    if (o !== null && o === t) {
      expected.add(k);
      continue;
    }
    if (b === null) {
      if (o !== null && t === null) {
        ops.push({ kind: 'insert', entry: O.get(k) });
        changes.added++;
        expected.add(k);
      } else if (o === null) {
        expected.add(k);
      } else {
        conflicts.push(conflictOf(O.get(k), null, O.get(k), T.get(k)));
        ops.push({ kind: 'set', entry: O.get(k), onto: T.get(k) });
        expected.add(k);
      }
      continue;
    }
    if (o === null && t === null) {
      changes.removed++;
      continue;
    }
    if (o === null) {
      if (t === b) {
        ops.push({ kind: 'delete', entry: T.get(k) });
        changes.removed++;
      } else {
        conflicts.push(conflictOf(T.get(k), B.get(k), null, T.get(k)));
        expected.add(k);
      }
      continue;
    }
    if (t === null) {
      if (o === b) {
        changes.removed++;
      } else {
        conflicts.push(conflictOf(O.get(k), B.get(k), O.get(k), null));
        ops.push({ kind: 'insert', entry: O.get(k) });
        expected.add(k);
      }
      continue;
    }
    if (o === b) {
      expected.add(k);
      continue;
    }
    if (t === b) {
      ops.push({ kind: 'set', entry: O.get(k), onto: T.get(k) });
      changes.changed++;
      expected.add(k);
      continue;
    }
    conflicts.push(conflictOf(O.get(k), B.get(k), O.get(k), T.get(k)));
    ops.push({ kind: 'set', entry: O.get(k), onto: T.get(k) });
    expected.add(k);
  }

  let text = textT;
  const rank = { delete: 0, set: 1, insert: 2 };
  const ordered = [...ops].sort((a, b) => rank[a.kind] - rank[b.kind] || sortKey(a.entry.word).localeCompare(sortKey(b.entry.word)));
  for (const op of ordered) {
    const plan =
      op.kind === 'delete'
        ? planDeleteEntry(text, op.entry.word)
        : op.kind === 'insert'
          ? planInsertEntry(text, { word: op.entry.word, senses: op.entry.senses })
          : planSetEntry(text, op.onto.word, { senses: op.entry.senses });
    if (plan.error) {
      return { error: { code: 'syncBadMerge', message: `合并「${op.entry.word}」时规划失败：${plan.error.message}`, details: plan.error.details } };
    }
    const edits = plan.edits ?? [plan];
    if (plan.noop || !edits.length) continue;
    text = applyEdits(text, edits);
  }
  text = carryStray(text, strayLines(textB, pb), strayLines(textO, po));

  const check = parse(text);
  if (check.errors.length) {
    return { error: { code: 'syncBadMerge', message: '合并结果解析不过，未写入', details: check.errors.slice(0, 20) } };
  }
  const got = new Set(check.entries.map((e) => e.word.toLowerCase()));
  if (got.size !== expected.size || [...got].some((k) => !expected.has(k))) {
    return { error: { code: 'syncBadMerge', message: '合并结果的词集合与预期不一致，未写入' } };
  }
  return { text, conflicts, changes };
}

// 本地相对 base 改了多少（写 commit message 用）：把 base 当作「远端没动」跑一遍合并，只取计数。
export function diffCounts(base, local) {
  const r = mergeVocab({ base, ours: local, theirs: base });
  return r.error ? { added: 0, removed: 0, changed: 0 } : r.changes;
}

// ---------------------------------------------------------------------------
// 传输：GitHub git data API。远端是真 git 仓库，这里只碰六个端点：读 ref、读 commit、
// 读文件、建 blob、建 tree、建 commit、更新 ref。每个请求带超时；错误映射成 sync* 错误码。
// ---------------------------------------------------------------------------
const API_BASE = 'https://api.github.com';
const encBranch = (branch) => branch.split('/').map(encodeURIComponent).join('/');

export function createGitHub({ repo, branch, token, fetchImpl = globalThis.fetch, apiBase = API_BASE, timeoutMs = 15000 }) {
  const root = `${apiBase.replace(/\/+$/, '')}/repos/${repo}`;
  const refPath = `/git/refs/heads/${encBranch(branch)}`;

  async function request(method, pathname, body) {
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      authorization: `Bearer ${token}`,
      'user-agent': 'VocabApp',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(`${root}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw syncError('syncOffline', `连不上 GitHub：${e.message}`);
    }
    if (res.status === 401) throw syncError('syncUnauthorized', 'GitHub 拒绝了这把密钥（401）');
    if (res.status === 403) {
      if (res.headers.get('x-ratelimit-remaining') === '0') {
        throw syncError('syncRateLimited', 'GitHub 接口额度用完了，等一会儿再同步', {
          resetAt: new Date(Number(res.headers.get('x-ratelimit-reset')) * 1000).toISOString(),
        });
      }
      throw syncError('syncUnauthorized', 'GitHub 拒绝了访问（403）：这把密钥没有这个仓库的权限');
    }
    if (res.status >= 500) throw syncError('syncRemoteError', `GitHub 出错了（${res.status}）`);
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, json };
  }

  async function ping() {
    const r = await request('GET', '');
    if (r.status === 200) return true;
    if (r.status === 404) return false;
    throw syncError('syncRemoteError', `探测仓库失败（${r.status}）`);
  }

  // 分支的 commit sha；空仓库（分支还没建）返回 null。
  async function getRef() {
    const r = await request('GET', `/git/ref/heads/${encBranch(branch)}`);
    if (r.status === 200) return { sha: r.json.object.sha };
    if (r.status === 404) {
      if (await ping()) return null;
      throw syncError('syncNoRepo', `找不到仓库 ${repo}，或这把密钥看不到它`);
    }
    throw syncError('syncRemoteError', `读分支失败（${r.status}）`);
  }

  const decode = (j) =>
    j.encoding === 'base64' ? Buffer.from(String(j.content || '').replace(/\n/g, ''), 'base64').toString('utf8') : String(j.content ?? '');

  // 钉住 commit 读文件：两个文件一定来自同一版。缺的文件给 null。
  async function readFiles(sha, names) {
    const out = {};
    for (const name of names) {
      const r = await request('GET', `/contents/${encodeURIComponent(name)}?ref=${encodeURIComponent(sha)}`);
      if (r.status === 404) out[name] = null;
      else if (r.status !== 200) throw syncError('syncRemoteError', `读 ${name} 失败（${r.status}）`);
      else out[name] = decode(r.json);
    }
    return out;
  }

  // 两个文件进同一个 commit。baseSha 为空是空仓库的首推（建分支）；否则在远端 head 上加一个 commit，
  // 更新 ref 时不许非 fast-forward（force:false）——别的设备刚推过就 422，交给上层重拉重合。
  async function commit({ baseSha, files, message }) {
    const tree = [];
    for (const f of files) {
      const b = await request('POST', '/git/blobs', { content: f.text, encoding: 'utf-8' });
      if (b.status !== 201) throw syncError('syncRemoteError', `建 blob 失败（${b.status}）`);
      tree.push({ path: f.path, mode: '100644', type: 'blob', sha: b.json.sha });
    }
    let baseTree = null;
    if (baseSha) {
      const c = await request('GET', `/git/commits/${encodeURIComponent(baseSha)}`);
      if (c.status !== 200) throw syncError('syncRemoteError', `读远端 commit 失败（${c.status}）`);
      baseTree = c.json.tree.sha;
    }
    const t = await request('POST', '/git/trees', { ...(baseTree ? { base_tree: baseTree } : {}), tree });
    if (t.status !== 201) throw syncError('syncRemoteError', `建 tree 失败（${t.status}）`);
    const cm = await request('POST', '/git/commits', { message, tree: t.json.sha, parents: baseSha ? [baseSha] : [] });
    if (cm.status !== 201) throw syncError('syncRemoteError', `建 commit 失败（${cm.status}）`);
    if (baseSha) {
      const u = await request('PATCH', `/git/refs/heads/${encBranch(branch)}`, { sha: cm.json.sha, force: false });
      if (u.status === 422) throw syncError('syncRace', '远端刚被别的设备更新，重试');
      if (u.status !== 200) throw syncError('syncRemoteError', `更新分支失败（${u.status}）`);
    } else {
      const u = await request('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: cm.json.sha });
      if (u.status === 422) throw syncError('syncRace', '分支刚被别的设备建好，重试');
      if (u.status !== 201) throw syncError('syncRemoteError', `建分支失败（${u.status}）`);
    }
    return { sha: cm.json.sha };
  }

  return { ping, getRef, readFiles, commit, refPath };
}

// ---------------------------------------------------------------------------
// 编排：状态文件 .state/sync.json（head + 上次同步时的远端内容 base + 冲突清单），
// 写盘一律走 store 的队列与备份，本地被改过就重算（syncLocalChanged），远端被抢先就重拉（syncRace）。
// ---------------------------------------------------------------------------
const freshState = () => ({
  head: null,
  base: {},
  conflicts: [],
  lastSync: null,
  lastResult: null,
  lastError: null,
  // 上一次「把远端内容写进本机」的时刻。前端拿它判断界面里的词表是不是过期了。
  lastApplied: null,
  attempts: 0,
});
const lineCount = (t) => linesOf(t).length;
const defaultDevice = () => (process.env.VOCAB_MOBILE === '1' ? 'android' : 'desktop');

export function createSync({
  store,
  logFile,
  settings,
  token,
  stateFile,
  fetchImpl = globalThis.fetch,
  device = defaultDevice(),
  fs = realFs,
  now = () => new Date(),
  debounceMs = 8000,
  pollMs = 20000,
  startupDelayMs = 3000,
}) {
  const readState = () => {
    const s = stateFile.read();
    return s && typeof s === 'object' ? { ...freshState(), ...s } : freshState();
  };
  const logPath = () => (typeof logFile === 'function' ? logFile() : logFile);
  const readText = (p) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return '';
      throw e;
    }
  };
  const readLocal = () => ({ vocab: store.readFile(), log: readText(logPath()) });
  const safeLocal = () => {
    try {
      return readLocal();
    } catch {
      return null;
    }
  };
  const filesOf = (L) => [
    { path: VOCAB_NAME, text: L.vocab },
    { path: LOG_NAME, text: L.log },
  ];
  const remoteBase = (R) => ({ [VOCAB_NAME]: R[VOCAB_NAME], [LOG_NAME]: R[LOG_NAME] ?? '' });
  const localBase = (L) => ({ [VOCAB_NAME]: L.vocab, [LOG_NAME]: L.log });
  const dirty = (s, L) => L !== null && (L.vocab !== (s.base[VOCAB_NAME] ?? '') || L.log !== (s.base[LOG_NAME] ?? ''));

  const messageOf = (base, L) => {
    const c = base ? diffCounts(base[VOCAB_NAME] ?? '', L.vocab) : { added: parse(L.vocab).entries.length, removed: 0, changed: 0 };
    const ratings = Math.max(0, lineCount(L.log) - lineCount(base ? base[LOG_NAME] ?? '' : ''));
    return `sync from ${device}：词表 +${c.added}/−${c.removed}/~${c.changed}${ratings ? ` · 评分 +${ratings}` : ''}`;
  };

  const writeLog = (text) => {
    const p = logPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, p);
  };

  // 写本地：在 store 的队列里比对「读到的本地文本」是否还是现在这份，变了就抛 syncLocalChanged 让上层重算。
  // 日志在同步期间可能被追加了（评分是高频写），写之前把新追加的并进去，一条都不丢。
  const writeLocal = ({ vocab, log, expect }) =>
    store.enqueue(() => {
      const curV = store.readFile();
      const curL = readText(logPath());
      if (curV !== expect.vocab) throw syncError('syncLocalChanged', '同步期间本机词表被改了，重算一次');
      const logText = curL === expect.log ? log : mergeLog(curL, log);
      if (vocab !== curV) store.writeWithBackup(vocab);
      if (logText !== curL) writeLog(logText);
      return { vocab, log: logText };
    });

  let running = null;
  let timer = null;
  let poller = null;
  let startupTimer = null;

  const finish = (s, result, err) => {
    s.lastResult = result;
    s.lastSync = now().toISOString();
    s.lastError = err ? { code: err.code, message: err.message, at: s.lastSync } : null;
    s.attempts = err ? (s.attempts || 0) + 1 : 0;
  };

  // 失败退避（README §7.4）：第 1 次失败后等 1 分，之后 5 分、15 分，再往后每小时一次。
  // 只有自动轮次受它管——手动「立即同步」永远照发，改完词表想马上看到远端跟上是人应有的能力。
  const BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000];
  const backoffWindow = (attempts) => BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
  const inBackoff = (s) => {
    if (s.lastResult !== 'error' || !s.lastError) return false;
    const at = Date.parse(s.lastError.at || s.lastSync || '');
    return !Number.isNaN(at) && now().getTime() - at < backoffWindow(s.attempts || 1);
  };
  // 重试也救不回来的错误（密钥不对、仓库不存在、额度用完）：连「本机改了所以再试一次」都先按住，
  // 否则一次没配好的同步会在用户每改一个词时被重新敲一遍。
  const RETRYLESS = new Set(['syncUnauthorized', 'syncNoRepo', 'syncRateLimited']);

  const status = (s = readState()) => {
    const cfg = settings();
    const L = safeLocal();
    return {
      enabled: Boolean(cfg.enabled && cfg.repo),
      repo: cfg.repo || null,
      branch: cfg.branch || null,
      keyName: cfg.keyName || null,
      hasToken: Boolean(token(cfg.keyName)),
      head: s.head,
      lastSync: s.lastSync,
      lastApplied: s.lastApplied,
      lastResult: s.lastResult,
      lastError: s.lastError,
      conflicts: s.conflicts,
      dirty: dirty(s, L),
      localOk: L !== null,
      running: Boolean(running),
      // 失败退避的下一趟大概什么时候（前端据此告诉用户「它还会自己试」）
      nextTry:
        s.lastResult === 'error' && s.lastError?.at
          ? new Date(Date.parse(s.lastError.at) + backoffWindow(s.attempts || 1)).toISOString()
          : null,
    };
  };

  // first 只在首次同步（本地还没有 base、远端已有内容）时有效：'remote' 以远端为准、'local' 以本机为准、
  // 'merge' 逐词比对。不给就只报 firstChoice，什么都不动。
  const run = ({ reason = 'manual', first } = {}) => {
    const cfg = settings();
    if (!cfg.enabled || !cfg.repo) return Promise.resolve({ ...status(), reason: 'disabled' });
    if (running) return running;
    running = (async () => {
      const s = readState();
      const tok = token(cfg.keyName);
      const gh = createGitHub({ repo: cfg.repo, branch: cfg.branch, token: tok, fetchImpl });
      let attempt = 0;
      for (;;) {
        attempt++;
        try {
          if (!tok) throw syncError('syncUnauthorized', `没有名为 ${cfg.keyName} 的密钥`);
          const L = readLocal();
          const ref = await gh.getRef();
          if (ref === null) {
            const commit = await gh.commit({ baseSha: null, files: filesOf(L), message: messageOf(null, L) });
            s.head = commit.sha;
            s.base = localBase(L);
            s.conflicts = [];
            finish(s, 'ok', null);
            break;
          }
          if (ref.sha === s.head) {
            if (s.conflicts.length) {
              finish(s, 'conflicts', null);
              break;
            }
            if (!dirty(s, L)) {
              finish(s, 'ok', null);
              break;
            }
            const commit = await gh.commit({ baseSha: ref.sha, files: filesOf(L), message: messageOf(s.base, L) });
            s.head = commit.sha;
            s.base = localBase(L);
            finish(s, 'ok', null);
            break;
          }
          const R = await gh.readFiles(ref.sha, [VOCAB_NAME, LOG_NAME]);
          // 分支有了、里面却没有词表（仓库里只放了 README 之类）：当首推处理，只是 parent 用当前 head
          if (R[VOCAB_NAME] === null) {
            const commit = await gh.commit({ baseSha: ref.sha, files: filesOf(L), message: messageOf(null, L) });
            s.head = commit.sha;
            s.base = localBase(L);
            s.conflicts = [];
            finish(s, 'ok', null);
            break;
          }
          const firstTime = s.base[VOCAB_NAME] === undefined;
          if (firstTime && first === undefined) {
            finish(s, 'firstChoice', null);
            break;
          }
          if (first === 'remote' && firstTime) {
            const written = await writeLocal({ vocab: R[VOCAB_NAME], log: R[LOG_NAME] ?? '', expect: L });
            s.head = ref.sha;
            s.base = remoteBase(R);
            s.conflicts = [];
            if (written.vocab !== L.vocab) s.lastApplied = now().toISOString();
            finish(s, 'ok', null);
            break;
          }
          if (first === 'local' && firstTime) {
            const commit = await gh.commit({ baseSha: ref.sha, files: filesOf(L), message: messageOf(null, L) });
            s.head = commit.sha;
            s.base = localBase(L);
            s.conflicts = [];
            finish(s, 'ok', null);
            break;
          }
          // 逐词比对：首次同步没有共同祖先，base 取空——两边各自加的词都留下，同一个词写得不同才进冲突清单。
          const base = firstTime ? {} : s.base;
          const mv = mergeVocab({ base: base[VOCAB_NAME], ours: L.vocab, theirs: R[VOCAB_NAME] });
          if (mv.error) throw syncError(mv.error.code, mv.error.message, mv.error.details);
          const ml = mergeLog(L.log, R[LOG_NAME] ?? '');
          const written = await writeLocal({ vocab: mv.text, log: ml, expect: L });
          s.head = ref.sha;
          s.base = remoteBase(R);
          s.conflicts = mv.conflicts;
          if (written.vocab !== L.vocab) s.lastApplied = now().toISOString();
          if (mv.conflicts.length) {
            finish(s, 'conflicts', null);
            break;
          }
          if (dirty(s, written)) {
            const commit = await gh.commit({ baseSha: ref.sha, files: filesOf(written), message: messageOf(s.base, written) });
            s.head = commit.sha;
            s.base = localBase(written);
          }
          finish(s, 'ok', null);
          break;
        } catch (e) {
          if ((e.code === 'syncRace' || e.code === 'syncLocalChanged') && attempt < 3) continue;
          // 词表文件被挪走、没权限之类的原生错误也收进同步这一族，界面才不会端出一句 ENOENT
          const mapped = String(e.code || '').startsWith('sync') ? e : syncError('syncLocalBroken', `本机词表读不出来：${e.message}`);
          finish(s, 'error', mapped);
          break;
        }
      }
      stateFile.write(s);
      // 先摘掉在飞标记再取状态：否则这一轮的响应里 running 永远是 true，芯片会停在「同步中」。
      running = null;
      return { ...status(s), reason, attempt };
    })().finally(() => {
      running = null;
    });
    return running;
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      run({ reason: 'change' }).catch(() => {});
    }, debounceMs);
    timer.unref?.();
  };

  // 每次写盘之后调一下：本地相对 base 脏了才排一次防抖同步，没脏就连请求都不发。
  const touch = () => {
    const cfg = settings();
    if (!cfg.enabled || !cfg.repo) return;
    const s = readState();
    if (!dirty(s, safeLocal())) return;
    if (RETRYLESS.has(s.lastError?.code) && inBackoff(s)) return;
    schedule();
  };

  const start = () => {
    startupTimer = setTimeout(() => {
      startupTimer = null;
      run({ reason: 'startup' }).catch(() => {});
    }, startupDelayMs);
    startupTimer.unref?.();
    poller = setInterval(() => {
      const cfg = settings();
      // 没开同步就不必读词表和状态文件了——这个轮次是常驻的，关掉功能不该还在后台转。
      if (!cfg.enabled || !cfg.repo) return;
      if (inBackoff(readState())) return;
      run({ reason: 'poll' }).catch(() => {});
    }, pollMs);
    poller.unref?.();
  };
  const stop = () => {
    if (poller) clearInterval(poller);
    if (timer) clearTimeout(timer);
    if (startupTimer) clearTimeout(startupTimer);
    poller = null;
    timer = null;
    startupTimer = null;
  };

  // 解决一处冲突：选本机或远端那一版（某一边为空就是删除），写盘、摘掉这条；全解决完立刻推。
  const resolve = async ({ word, side }) => {
    if (side !== 'ours' && side !== 'theirs') throw syncError('badSide', 'side 只能是 ours 或 theirs');
    const s = readState();
    const c = s.conflicts.find((x) => x.kind === 'word' && x.word === word);
    if (!c) throw syncError('conflictNotFound', `没有这个冲突：${word}`);
    const pick = side === 'ours' ? c.ours : c.theirs;
    await store.enqueue(() => {
      const text = store.readFile();
      const local = parse(text).entries.find((e) => e.word.toLowerCase() === word.toLowerCase());
      let plan;
      if (pick === null) {
        plan = local ? planDeleteEntry(text, local.word) : { edits: [], noop: true };
      } else {
        const senses = parse(pick).entries[0]?.senses;
        plan = local ? planSetEntry(text, local.word, { senses }) : planInsertEntry(text, { word, senses });
      }
      if (plan.error) throw syncError('badResolve', plan.error.message, plan.error.details);
      const edits = plan.edits ?? [plan];
      if (edits.length && !plan.noop) store.writeWithBackup(applyEdits(text, edits));
    });
    s.conflicts = s.conflicts.filter((x) => x !== c);
    stateFile.write(s);
    if (s.conflicts.length) return status(s);
    return run({ reason: 'resolve' });
  };

  // 测试连接：只探仓库认不认、这把钥匙有没有权限。repo / branch / keyName 可以现场给（设置页
  // 还没保存就先试填的那份），不给就用已存的。
  const test = async (over = {}) => {
    const cfg = { ...settings(), ...Object.fromEntries(Object.entries(over).filter(([, v]) => typeof v === 'string')) };
    if (!cfg.repo) throw syncError('syncNoRepo', '还没填同步仓库');
    const tok = token(cfg.keyName);
    if (!tok) throw syncError('syncUnauthorized', `没有名为 ${cfg.keyName || '（空）'} 的密钥`);
    const ok = await createGitHub({ repo: cfg.repo, branch: cfg.branch, token: tok, fetchImpl }).ping();
    if (!ok) throw syncError('syncNoRepo', `找不到仓库 ${cfg.repo}，或这把密钥看不到它`);
    return { ok: true, repo: cfg.repo, branch: cfg.branch };
  };

  // 复习日志的追加入口：走 store 的队列，和同步的整文件写互斥，追加永远不会被并集写覆盖掉。
  const appendLog = (entry) =>
    store.enqueue(() => {
      const p = logPath();
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.appendFileSync(p, `${JSON.stringify(entry)}\n`, 'utf8');
    });

  return { run, touch, start, stop, status, resolve, test, appendLog };
}
