import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import dgram from 'node:dgram';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  applyEdits,
  glossPointers,
  parse,
  planDeleteEntry,
  planInsertEntry,
  planSetChecked,
  planSetEntry,
  planSetSensesChecked,
  wordProblem,
} from './vocab.js';
import { createStore } from './store.js';
import { createStateFile } from './state-file.js';
import { openInEditor, pickWindowsFile } from './desktop-host.js';
import { createSession } from './session.js';
import { createSync, LOG_NAME, WRITING_NAME } from './sync.js';
import { parseLog, replay, dueCards, newPicks, promotions } from './srs.js';
import {
  parse as parseWriting,
  findBlock as findWritingBlock,
  planSetLevel as planWritingLevel,
  planSetNote as planWritingNote,
  applyWritingEdits,
  dayKind,
  todayStr,
  LEVELS as WRITING_LEVELS,
} from './writing.js';
import { createAi, CONTRACTS } from './ai.js';
import { createSettings, DEFAULTS, modelEndpoints } from './settings.js';
import { createCefr, CEFR_LEVELS } from './cefr.js';
import { loadConfig } from './config.js';
import { moduleDir } from './dirname.js';

const PUBLIC = path.join(moduleDir(import.meta.url), 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
};
const BODY_LIMIT = 1_000_000;
// 档位复判一轮问几次：并行问三次取平均。多问几次只是压单次判断的偶然性，三次够用，
// 而且一条义项每多一票就是多一次调用（全表 800 多条义项，五票比三票多两千次）。
const LEVEL_VOTES = 3;
const AI_STATUS = { aiConfig: 503, aiHttp: 502, aiNetwork: 502, aiEmpty: 502, aiJson: 502, aiShape: 502 };
const PLAN_STATUS = {
  wordExists: 409,
  parseErrors: 409,
  wordNotFound: 404,
};
const SESSION_STATUS = {
  sessionNotRunning: 409,
  sessionRunning: 409,
  sessionOutOfOrder: 409,
  sessionQueueFinished: 409,
  sessionSettled: 409,
  nothingResolved: 409,
  sessionPaused: 409,
  sessionNotPaused: 409,
  sensesPending: 409,
  senseResolved: 409,
  emptyScope: 400,
  badMode: 400,
  badCount: 400,
  badAnswers: 400,
  badSense: 400,
  badLang: 400,
  wordNotFound: 404,
};

// 同步（D68）的错误码 → HTTP 状态，就是 sync.js 会抛的那一网：401/404/429 对上 GitHub 给的原因，
// 合并与写盘这两类是「数据对不上」，用 422 让它和「你没填对」区分开。
const SYNC_STATUS = {
  syncNoRepo: 404,
  syncUnauthorized: 401,
  syncRateLimited: 429,
  syncOffline: 502,
  syncRemoteError: 502,
  syncRace: 409,
  syncLocalChanged: 409,
  syncBadMerge: 422,
  syncBadRemote: 422,
  syncLocalBroken: 422,
  conflictNotFound: 404,
  badSide: 400,
  badResolve: 422,
};

// 安卓 App 里主界面（http://127.0.0.1:端口）那个 WebView 没有 Capacitor 插件桥，写文件与系统
// 分享只能去自家桥页 https://localhost 做；桥页要拿内容就得跨一次源。只放行 Capacitor 那几个
// 自家 origin（Origin 由浏览器写死，网页伪造不了），其余请求一个 CORS 头都不带——本服务没有
// 任何鉴权，能少开一寸是一寸。
const BRIDGE_ORIGINS = new Set(['https://localhost', 'http://localhost', 'capacitor://localhost']);
const bridgeCors = (req) => (BRIDGE_ORIGINS.has(req.headers.origin) ? { 'access-control-allow-origin': req.headers.origin } : {});

function httpError(status, code, message, details) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  if (details) e.details = details;
  return e;
}

function sendJson(res, status, body) {
  // 客户端中途断开（界面上的「终止」）之后这里还会被走到：往销毁了的 socket 上写会抛，
  // 抛在处理函数外面就是未捕获异常。连接没了就没什么可回的，直接收工。
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// 带协商压缩的版本给中央分发器用：/api/entries 一份就 270KB+，手机那头走局域网也要实打实
// 传这么多字节；gzip 后 JSON 能压到五分之一。错误响应与小于 2KB 的成功响应不值得压。
function sendJsonGz(req, res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const buf = Buffer.from(JSON.stringify(body));
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  if (buf.length > 2048 && /gzip/.test(String(req.headers['accept-encoding'] || ''))) {
    headers['content-encoding'] = 'gzip';
    headers.vary = 'accept-encoding';
    res.writeHead(status, headers);
    res.end(zlib.gzipSync(buf));
    return;
  }
  res.writeHead(status, headers);
  res.end(buf);
}

function sendError(res, status, code, message, details) {
  sendJson(res, status, { error: { code, message, ...(details ? { details } : {}) } });
}

// 上游失败原样端上去：没配模型就是 503、上游抽风就是 502，认不出的码按 502 兜底。
// 个别路由要另判（「测试连通」把 aiConfig 当输入错误报 400），用 configStatus 覆盖，
// 并顺手带上上游响应体。
function upstreamError(e, { configStatus = AI_STATUS.aiConfig, details } = {}) {
  const status = e.code === 'aiConfig' ? configStatus : AI_STATUS[e.code] || 502;
  return httpError(status, e.code || 'aiUnknown', e.message, details);
}

// sync.js 抛的错误端上去：认得的码查 SYNC_STATUS，认不出的（读写了磁盘才爆的）按 500。
function syncHttpError(e) {
  return httpError(SYNC_STATUS[e.code] || 500, e.code || 'syncFailed', e.message, e.details);
}

// 只认本机回环的判定（设备迁移用，D46）：密钥值只有运行服务这台机器自己取得走，
// 局域网里的其他设备（哪怕开着 lanAccess）一律 403。
export function isLoopbackRequest(req) {
  const addr = req?.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function project(e) {
  return {
    chapter: e.chapter,
    word: e.word,
    definition: e.definition,
    chinese: e.chinese ?? null,
    mastery: e.mastery,
    difficulty: e.difficulty,
    example: e.example,
    senses: (e.senses || []).map((s) => ({
      level: s.level,
      definition: s.definition ?? null,
      chinese: s.chinese ?? null,
      example: s.example,
      checked: s.checked,
    })),
  };
}

const senseList = (e) =>
  e.senses.length
    ? e.senses
    : [{ level: e.difficulty, definition: null, chinese: e.chinese ?? null, example: e.example, checked: false }];

// 词表路径当前的状况：没填 / 不是文件 / 好着。设置页据此提示。
function vocabFileProblem(p) {
  if (!p) return '还没设置词表路径';
  try {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return null;
    return `找不到这个文件：${p}`;
  } catch (e) {
    return `这个路径打不开：${e.message}`;
  }
}

// 一批条目一次写盘、一份备份：重构与档位复判共用同一条写盘路径。
function commitEntries(store, items) {  return store.enqueue(() => {
    const text = store.readFile();
    const edits = [];
    const failed = [];
    let written = 0;
    for (const item of items) {
      if (!item || typeof item.word !== 'string' || !item.word.trim()) {
        throw httpError(400, 'badItems', 'items 每项需要 word');
      }
      const word = item.word.trim();
      const plan = planSetEntry(text, word, { senses: item.senses, checked: item.checked });
      if (plan.error) {
        failed.push({ word, reason: plan.error.code, message: plan.error.message });
        continue;
      }
      if (plan.noop) continue;
      edits.push(...plan.edits);
      written += 1;
    }
    const backup = edits.length ? store.writeWithBackup(applyEdits(text, edits)).backup : null;
    return { status: 200, body: { changed: written, failed, backup } };
  });
}

function readEntries(store) {
  const { entries, errors, stats } = store.readParsed();
  if (errors.length) {
    throw httpError(500, 'parseErrors', '词表解析失败，已拒绝读取', errors.slice(0, 20));
  }
  return { entries: entries.map(project), stats };
}

// 词头的规矩在 vocab.js 的 wordProblem 一处；这里先把请求里的原始值收成规范形状。
// 换行只能在原样里查出来（一压空白就变成普通空格了），所以原样与规范形状各过一遍。
function readWord(body) {
  const raw = body?.word;
  if (typeof raw !== 'string') throw httpError(400, 'badWord', 'word 必须是字符串');
  const bad = wordProblem(raw) || wordProblem(raw.replace(/\s+/g, ' ').trim());
  if (bad) throw httpError(400, bad.error.code, bad.error.message);
  return raw.replace(/\s+/g, ' ').trim();
}

function readAnswer(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw httpError(400, 'badAnswer', `${name} 不能为空`);
  }
  return value.trim();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) tooLarge = true;
      else chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, 'tooLarge', `请求体超过 ${BODY_LIMIT} 字节`));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => reject(httpError(400, 'badJson', '请求体读取失败')));
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  let body;
  try {
    body = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw httpError(400, 'badJson', '请求体不是合法 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'badJson', '请求体必须是 JSON 对象');
  }
  return body;
}

function serveStatic(name, res) {
  let abs;
  try {
    abs = path.resolve(PUBLIC, decodeURIComponent(name));
  } catch {
    return sendError(res, 400, 'badPath', '路径无法解码');
  }
  if (!abs.startsWith(PUBLIC + path.sep)) return sendError(res, 404, 'notFound', '未找到');
  if (path.basename(abs).startsWith('.')) return sendError(res, 404, 'notFound', '未找到');
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return sendError(res, 404, 'notFound', '未找到');
  res.writeHead(200, {
    'content-type': MIME[path.extname(abs)] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  fs.createReadStream(abs).pipe(res);
}

// store / config / settings 由宿主建好传进来（桌面启动块与测试各自建一份），这里只负责路由。
// internalVocabFile：部署自带的「应用内部词表」——只有移动版沙盒有这个概念（宿主把路径传进来），
// 设置页据此提供「用回应用内词表」。桌面版是 null，那个入口不出现。
export function createApp({ store, config, ai, settingsStore, cefr, internalVocabFile = null, syncInit = {}, clock = () => Date.now() }) {
  const grades = cefr || createCefr({ dataFile: config.cefrFile });
  const sessionRunner = ai
    ? createSession({
        store,
        ai,
        stateFile: createStateFile({ file: path.join(config.stateDir, 'session.json') }),
      })
    : null;
  const currentSettings = () => settingsStore.get().settings;
  const modelList = () => [
    ...new Set([currentSettings().model, ...currentSettings().extraModels.map((m) => m.name)].filter(Boolean)),
  ];

  // 双端同步（D68）：设置里的 sync 与密钥都现读，改了不用重启服务。复习日志跟词表放同一个目录。
  // syncInit 是给测试注入假远端与短防抖的，生产留空。
  const syncConfig = () => currentSettings().sync || {};
  const sync = createSync({
    store,
    logFile: () => path.join(path.dirname(store.target()), LOG_NAME),
    settings: syncConfig,
    token: (keyName) => config.readKeys()[keyName] || '',
    stateFile: createStateFile({ file: path.join(config.stateDir, 'sync.json') }),
    ...syncInit,
  });

  // 今日账（D70）：工作日的再认三段与周末的产出段，全部从词表与两份邻居文件现算，一次模型都不调。
  // 产出清单与词表同目录、同一套备份规矩，但自己一条写队列、自己一份 30 轮转。
  const NEW_WORDS_PER_DAY = 7;
  const WORDS_PER_WEEKEND = 6;
  const GRADES = [1, 2, 3, 4];
  const dataDir = () => path.dirname(store.target());
  const readSide = (p) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return '';
    }
  };
  const logFile = () => path.join(dataDir(), LOG_NAME);
  const writingFile = () => path.join(dataDir(), WRITING_NAME);
  const writingStore = createStore({
    file: writingFile,
    backupDir: config.backupDir || path.join(dataDir(), 'backups'),
    fs,
  });
  const byWord = (parsed, word) => parsed.entries.find((e) => e.word.toLowerCase() === String(word).toLowerCase()) || null;
  // 对外一律用「义项在这条词条里的第几条」做键（与 `word#sense`、planSetSensesChecked 同口径）；
  // 解析结果里那个 `index` 是文件行号，只属于写盘定位，不能端给界面或日志。
  const senseViews = (entry) => entry.senses.map((s, i) => ({ sense: i, level: s.level, definition: s.definition, chinese: s.chinese, example: s.example, checked: s.checked }));
  // 一个词练哪条义项：已勾里挑档位最高的那条（最难的先上），同档取靠前那条。
  const hardestChecked = (entry) => {
    let best = -1;
    entry.senses.forEach((s, i) => {
      if (!s.checked) return;
      if (best < 0 || CEFR_LEVELS.indexOf(s.level) > CEFR_LEVELS.indexOf(entry.senses[best].level)) best = i;
    });
    return best < 0 ? null : senseViews(entry)[best];
  };

  function writingBook() {
    const parsed = parseWriting(readSide(writingFile()));
    return {
      ...parsed,
      gradeOf: (word) => parsed.blocks.find((b) => b.key === String(word).toLowerCase())?.level ?? null,
    };
  }

  function todayBook(now = clock()) {
    const parsed = store.readParsed();
    if (parsed.errors.length) {
      throw httpError(500, 'parseErrors', '词表有解析不了的行，先修好再看今日', { errors: parsed.errors.slice(0, 5) });
    }
    const { entries } = parsed;
    const states = replay(parseLog(readSide(logFile())).entries);
    const rated = new Set(states.keys());
    const key = (w, s) => `${String(w).toLowerCase()}#${s}`;
    const isChecked = (w, s) => Boolean(byWord(parsed, w)?.senses[s]?.checked);
    const day = dayKind(now);
    const date = todayStr(now);
    const uncheckedWords = entries.filter((e) => e.senses.some((s) => !s.checked));

    const newWords =
      day === 'weekday'
        ? newPicks(uncheckedWords.map((e) => e.word), date, NEW_WORDS_PER_DAY).map((w) => {
            const e = byWord(parsed, w);
            return { word: e.word, chapter: e.chapter, senses: senseViews(e).filter((v) => !v.checked) };
          })
        : [];

    const due = [];
    for (const st of dueCards(states, now)) {
      const e = byWord(parsed, st.w);
      const view = e ? senseViews(e)[st.s] : null;
      if (!view || view.checked) continue;
      due.push({ ...view, word: e.word, chapter: e.chapter, dueAt: st.dueAt, intervalDays: st.intervalDays, lastG: st.lastG, missed: false });
    }
    // 漏网：进过复习的词里那些既没评上也没勾上的义项，并进到期段，界面上不另立第四段。
    for (const e of entries) {
      const views = senseViews(e);
      if (!views.some((v) => rated.has(key(e.word, v.sense)))) continue;
      for (const v of views) {
        if (v.checked || rated.has(key(e.word, v.sense))) continue;
        due.push({ ...v, word: e.word, chapter: e.chapter, dueAt: null, intervalDays: 0, lastG: 0, missed: true });
      }
    }

    const promote = [];
    for (const st of promotions(states, isChecked)) {
      const e = byWord(parsed, st.w);
      const view = e ? senseViews(e)[st.s] : null;
      if (!view || view.checked) continue;
      promote.push({ ...view, word: e.word, chapter: e.chapter, intervalDays: st.intervalDays });
    }

    const writing = writingBook();
    const items = [];
    if (day === 'weekend') {
      const cands = entries.filter((e) => writing.gradeOf(e.word) !== 3 && hardestChecked(e)).map((e) => e.word);
      for (const w of newPicks(cands, date, WORDS_PER_WEEKEND)) {
        const e = byWord(parsed, w);
        items.push({ ...hardestChecked(e), word: e.word, chapter: e.chapter, writing: writing.gradeOf(e.word) });
      }
    }

    return {
      day,
      date,
      counts: { newWords: newWords.length, due: due.length, promotions: promote.length, writing: items.length },
      pool: uncheckedWords.length,
      newWords,
      due,
      promotions: promote,
      writing: {
        items,
        blocks: writing.blocks.map((b) => ({ word: b.word, level: b.level, date: b.date, note: b.note })),
        errors: writing.errors.length,
      },
    };
  }

  // 日志只追加：id 由写入方现编，同步按 id 取并集，两台设备撞车的概率可以忽略。
  const logId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  // 判对了就把档位落到 2——工具只写 1 与 2，3 档是「用进过自己的作文」，只有人手点得出（D70）。
  const setWritingLevels = (words) =>
    writingStore.enqueue(() => {
      let cur = readSide(writingFile());
      let changed = 0;
      for (const w of words) {
        const plan = planWritingLevel(cur, w, 2, todayStr(clock()));
        if (plan.error || plan.noop) continue;
        cur = applyWritingEdits(cur, plan.edits);
        changed += 1;
      }
      if (!changed) return { changed: 0, backup: null };
      const { backup } = writingStore.writeWithBackup(cur);
      return { changed, backup };
    });

  const getRoutes = {
    '/api/today': () => ({ status: 200, body: todayBook() }),

    '/api/entries': () => ({ status: 200, body: readEntries(store) }),


    '/api/settings': (req) => {
      const { settings: s, error } = settingsStore.get();
      const keys = config.readKeys();
      return {
        status: 200,
        body: {
          settings: s,
          settingsError: error,
          contracts: { entry: CONTRACTS.entry, judge: CONTRACTS.judge, produce: CONTRACTS.produce },
          models: modelList(),
          keyNames: Object.keys(keys),
          // 前端按平台收功能：「打开配置文件」只有 Windows 有（notepad），密钥值管理只在移动版有（keysFile）；
          // local 是「前端就在运行服务这台机器上」——IP 回环判定，决定「浏览…」按钮能不能用
          // （它弹的是服务所在电脑的桌面文件框，只有本机亲眼看得到）。
          platform: process.platform,
          local: isLoopbackRequest(req),
          keysFile: config.keysFile,
          // 词表路径本身只在 settings.vocabFile 一处；这里只补一句「那个文件现在读不读得开」。
          vocabFileError: vocabFileProblem(s.vocabFile),
          internalVocabFile: internalVocabFile ? path.resolve(internalVocabFile) : null,
          hasKey: Boolean(Object.keys(keys).length),
        },
      };
    },

    // 整表导出：把当前词表原文作为附件下发（移动版里这是把词表带出应用的正式通道）。
    '/api/vocab/export': (req) => {
      const text = store.readFile();
      const stamp = new Date().toISOString().slice(0, 10);
      return {
        status: 200,
        raw: true,
        headers: { 'content-disposition': `attachment; filename="Vocabulary-${stamp}.md"`, ...bridgeCors(req) },
        body: text,
      };
    },

    // 设备迁移（D46）：导出**一份完整的设备包**——密钥 + 设置 + 整份词表（D50 起词表在这里拼，
    // 前端只管把这份文件交出去：手机上要交给系统分享，而那边没有插件桥，只能让桥页自己来取，
    // 所以内容必须一个请求就能拿全）。密钥值只在回环请求里下发：LAN 上别的设备来导，包照样给，
    // 但 keys 是空的，包里的 keysOmitted 写明这件事。
    '/api/migrate/export': (req) => {
      const loopback = isLoopbackRequest(req);
      const { settings: s, error } = settingsStore.get();
      const device = process.env.VOCAB_MOBILE === '1' ? 'android' : 'desktop';
      const pack = {
        kind: 'vocabapp-pack',
        version: 1,
        exportedAt: new Date().toISOString(),
        device,
        keys: loopback ? config.readKeys() : {},
        keysOmitted: !loopback,
        settings: s,
        settingsError: error || null,
        vocabText: store.readFile(),
      };
      return {
        status: 200,
        raw: true,
        headers: { 'content-disposition': `attachment; filename="vocab-device-${device}.vocabpack.json"`, ...bridgeCors(req) },
        body: `${JSON.stringify(pack, null, 2)}\n`,
      };
    },

    // 进程启动以来的模型用量：一次批量跑几千次调用，前端拿两次读数相减就知道这轮花了多少。
    '/api/usage': () => ({ status: 200, body: { usage: ai ? ai.usage() : { calls: 0, prompt: 0, completion: 0, reasoning: 0 } } }),

    // 同步芯片读的那一份状态：开关与配置、上次同步时间/结果、错误、未解决的冲突、本机是否脏。
    '/api/sync': () => ({ status: 200, body: sync.status() }),

    '/api/session': () => {
      if (!sessionRunner) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const state = sessionRunner.status();
      return {
        status: 200,
        body: {
          state,
          current: sessionRunner.current(),
          study: sessionRunner.study(),
          preview: state ? sessionRunner.preview() : null,
        },
      };
    },

  };

  async function sessionCall(req, fn) {
    if (!sessionRunner) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
    const body = await readJson(req);
    try {
      return { status: 200, body: await fn(body) };
    } catch (e) {
      if (SESSION_STATUS[e.code]) throw httpError(SESSION_STATUS[e.code], e.code, e.message);
      if (AI_STATUS[e.code]) throw httpError(AI_STATUS[e.code], e.code, e.message);
      throw httpError(500, 'sessionInternal', e.message);
    }
  }

  // 一票怎么算：只认 CEFR 六档（网络失败、坏 JSON、模型报了别的档位都算空票），
  // 六档折 0–5 取平均再四舍五入回档，`.5` 向上（偏向更难的那一档）。
  function tally(votes) {
    const valid = votes.filter((v) => CEFR_LEVELS.includes(v));
    if (!valid.length) return { level: null, votes, valid: 0, agree: 0, mean: null };
    const numbers = valid.map((v) => CEFR_LEVELS.indexOf(v));
    const mean = numbers.reduce((a, b) => a + b, 0) / numbers.length;
    const level = CEFR_LEVELS[Math.min(CEFR_LEVELS.length - 1, Math.max(0, Math.round(mean)))];
    return {
      level,
      votes,
      valid: valid.length,
      agree: votes.filter((v) => v === level).length,
      mean: Number(mean.toFixed(2)),
    };
  }

  // 一批义项一起定档：LEVEL_VOTES 遍并行，每遍都是同一批（一遍里每条各得一票）。
  // 好处是固定的那份规则与说明只摊一次；代价是一遍里出一条坏数据会连累同批的其他条目，
  // 所以前端按固定条数分批、坏的那个再回队列等下一批（D37）。
  async function voteLevelBatch(items, model, signal) {
    const rounds = await Promise.all(
      Array.from({ length: LEVEL_VOTES }, () =>
        ai.levelVoteBatch(items, { model, signal }).then(
          (r) => r.levels,
          (e) => ({ error: e }),
        ),
      ),
    );
    // 三遍全挂（没配模型、上游连不上）：把真实的失败端上去，别让它埋进每条的「没定出档位」。
    const dead = rounds.filter((r) => !Array.isArray(r));
    if (dead.length === rounds.length) throw upstreamError(dead[0].error);
    return items.map((_, i) => tally(rounds.map((r) => (Array.isArray(r) ? r[i] : null))));
  }

  const postRoutes = {
    '/api/draft': async (req) => {
      if (!ai) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const body = await readJson(req);
      const word = readWord(body);
      try {
        const d = await ai.sensesEntry(
          { word, current: null, withChinese: body.withChinese === true },
          { model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : currentSettings().model },
        );
        return {
          status: 200,
          body: {
            word,
            senses: d.senses,
            note: d.note,
            trace: grades.trace(word),
            // 释义正好等于表里另一个词头的提示（D65）：≤B1 的放行，更高的由卡片标出来让人改。
            pointers: glossPointers(store.readParsed().entries, d.senses, word),
          },
        };
      } catch (e) {
        throw upstreamError(e);
      }
    },

    '/api/example': async (req) => {
      if (!ai) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const body = await readJson(req);
      const word = readWord(body);
      const definition = typeof body.definition === 'string' ? body.definition.trim() : '';
      try {
        const example = await ai.exampleEntry(word, definition, {
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : currentSettings().model,
        });
        return { status: 200, body: example };
      } catch (e) {
        throw upstreamError(e);
      }
    },

    '/api/open-config': async (req) => {
      // 「打开配置文件」用 Windows 的记事本；移动版界面上这两个按钮本来就藏起来，这里再兜一层
      if (process.platform !== 'win32') throw httpError(501, 'notSupported', '此平台不支持从界面打开配置文件');
      const body = await readJson(req);
      const target = body.which === 'env' ? config.envFile : body.which === 'settings' ? config.settingsFile : null;
      if (!target) throw httpError(400, 'badTarget', "which 只能是 'env' 或 'settings'");
      if (!fs.existsSync(target)) throw httpError(404, 'fileNotFound', `文件不存在：${target}`);
      await openInEditor(target);
      return { status: 200, body: { ok: true, file: target } };
    },

    '/api/test-model': async (req) => {
      if (!ai) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const body = await readJson(req);
      const keyName = typeof body.keyName === 'string' ? body.keyName.trim() : '';
      if (!keyName) throw httpError(400, 'badKeyName', '缺少密钥名');
      const apiKey = config.readKeys()[keyName] || '';
      if (!apiKey) throw httpError(400, 'badKeyName', `.env 里没有名为 ${keyName} 的密钥（用 VOCAB_KEY_${keyName}=… 添加）`);
      const target = {
        baseUrl: typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : undefined,
        apiKey,
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
        extra: body.extra && typeof body.extra === 'object' && !Array.isArray(body.extra) ? body.extra : undefined,
      };
      try {
        return { status: 200, body: await ai.testTarget(target) };
      } catch (e) {
        throw upstreamError(e, { configStatus: 400, details: e.body });
      }
    },

    '/api/commit-add': async (req) => {
      const body = await readJson(req);
      const word = readWord(body);
      return store.enqueue(async () => {
        const text = store.readFile();
        const plan = planInsertEntry(text, {
          word,
          definition: body.definition,
          difficulty: body.difficulty,
          example: body.example,
          chinese: body.chinese || undefined,
          checked: body.checked,
          senses: Array.isArray(body.senses) ? body.senses : undefined,
        });
        if (plan.error) {
          throw httpError(
            PLAN_STATUS[plan.error.code] || 400,
            plan.error.code,
            plan.error.message,
            plan.error.details,
          );
        }
        const next = applyEdits(text, [plan]);
        const { backup } = store.writeWithBackup(next);
        const written = parse(next).entries.find((e) => e.word === word);
        return { status: 200, body: { entry: project(written), backup } };
      });
    },

    '/api/judge': async (req) => {
      if (!ai) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const body = await readJson(req);
      const word = readWord(body);
      const userDefinition = readAnswer(body.userDefinition, 'userDefinition');
      const userExample = typeof body.userExample === 'string' ? body.userExample.trim() : '';

      const found = readEntries(store).entries.filter((e) => e.word === word);
      if (!found.length) throw httpError(404, 'wordNotFound', `未找到词头：${word}`);
      if (found.length > 1) throw httpError(409, 'duplicateWord', `词头重复：${word}`);
      const current = found[0];
      const index = Number.isInteger(body.sense) ? body.sense : 0;
      const sense = senseList(current)[index];
      if (!sense) throw httpError(400, 'badSense', `义项序号超出范围：${index}`);

      let verdict;
      try {
        verdict = await ai.judgeEntry(
          {
            word,
            userDefinition,
            userExample,
            storedDefinition: sense.definition || current.definition,
            targetExample: sense.example || '',
          },
          { lang: body.lang === 'en' || body.lang === 'zh' ? body.lang : currentSettings().lang },
        );
      } catch (e) {
        throw upstreamError(e);
      }
      return {
        status: 200,
        body: { ...verdict, sense: index, checked: sense.checked, backup: null },
      };
    },

    '/api/set-checked': async (req) => {
      const body = await readJson(req);
      const word = readWord(body);
      if (typeof body.checked !== 'boolean') throw httpError(400, 'badChecked', 'checked 必须是布尔值');
      const index = body.sense === undefined ? 0 : body.sense;
      if (!Number.isInteger(index) || index < 0) throw httpError(400, 'badSense', 'sense 必须是非负整数');
      return store.enqueue(async () => {
        const text = store.readFile();
        const plan = planSetSensesChecked(text, word, [{ index, checked: body.checked }]);
        if (plan.error) {
          throw httpError(PLAN_STATUS[plan.error.code] || 400, plan.error.code, plan.error.message, plan.error.details);
        }
        if (plan.noop) return { status: 200, body: { ok: true, word, sense: index, checked: body.checked, backup: null } };
        const { backup } = store.writeWithBackup(applyEdits(text, plan.edits));
        return { status: 200, body: { ok: true, word, sense: index, checked: body.checked, backup } };
      });
    },

    '/api/commit-mastery': async (req) => {
      const body = await readJson(req);
      const words = body.words;
      if (!Array.isArray(words) || !words.length) throw httpError(400, 'badWords', 'words 必须是非空数组');
      if (typeof body.checked !== 'boolean') throw httpError(400, 'badChecked', 'checked 必须是布尔值');
      const targets = words.map((raw) => readWord({ word: raw }));
      return store.enqueue(() => {
        const text = store.readFile();
        const edits = [];
        const skipped = [];
        let changed = 0;
        for (const word of targets) {
          const plan = planSetChecked(text, word, body.checked);
          if (plan.error) {
            skipped.push({ word, reason: plan.error.code, message: plan.error.message });
            continue;
          }
          if (plan.noop) continue;
          edits.push(...plan.edits);
          changed += 1;
        }
        const backup = edits.length ? store.writeWithBackup(applyEdits(text, edits)).backup : null;
        return { status: 200, body: { changed, skipped, backup } };
      });
    },

    '/api/commit-edit': async (req) => {
      const body = await readJson(req);
      const word = readWord(body);
      return store.enqueue(async () => {
        const text = store.readFile();
        const plan = planSetEntry(text, word, {
          definition: body.definition,
          difficulty: body.difficulty,
          example: body.example,
          chinese: body.chinese,
          checked: body.checked,
          senses: Array.isArray(body.senses) ? body.senses : undefined,
        });
        if (plan.error) {
          throw httpError(PLAN_STATUS[plan.error.code] || 400, plan.error.code, plan.error.message, plan.error.details);
        }
        if (plan.noop) {
          const unchanged = readEntries(store).entries.find((e) => e.word === word);
          return { status: 200, body: { entry: unchanged, backup: null, noop: true } };
        }
        const next = applyEdits(text, plan.edits);
        const { backup } = store.writeWithBackup(next);
        const after = parse(next).entries.find((e) => e.word === word);
        return { status: 200, body: { entry: project(after), backup, noop: false } };
      });
    },

    '/api/commit-delete': async (req) => {
      const body = await readJson(req);
      const word = readWord(body);
      return store.enqueue(async () => {
        const text = store.readFile();
        const plan = planDeleteEntry(text, word);
        if (plan.error) {
          throw httpError(PLAN_STATUS[plan.error.code] || 400, plan.error.code, plan.error.message, plan.error.details);
        }
        const next = applyEdits(text, plan.edits);
        const { backup } = store.writeWithBackup(next);
        return { status: 200, body: { word, removed: plan.removed, stats: parse(next).stats, backup } };
      });
    },

    '/api/refactor': async (req, _url, signal) => {
      if (!ai) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const body = await readJson(req);
      const word = readWord(body);
      const text = store.readFile();
      const entry = parse(text).entries.find((e) => e.word === word);
      if (!entry) throw httpError(404, 'wordNotFound', `未找到词头：${word}`);
      const current = {
        checked: entry.mastery === 'full',
        headDefinition: entry.definition || null,
        headChinese: entry.chinese ?? null,
        senses: entry.senses.map((s) => ({
          level: s.level,
          definition: s.definition,
          chinese: s.chinese,
          example: s.example,
        })),
        rawLines: [entry.raw, ...entry.childLines],
      };
      let proposal;
      try {
        proposal = await ai.sensesEntry(
          { word, current, withChinese: entry.senses.some((s) => s.chinese) },
          { model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : currentSettings().model, signal },
        );
      } catch (e) {
        throw upstreamError(e);
      }
      const senses = proposal.senses.map((s, i) => ({
        ...s,
        checked: entry.senses[i] ? entry.senses[i].checked : entry.mastery === 'full',
      }));
      const checked = senses.every((s) => s.checked);
      // 只探「结构上能不能写」：档位这会儿还是 null（等投票），拿它去探会一律报
      // badDifficulty，界面上就成了「无法写盘：难度必须属于 CEFR 六档：null」。档位一律是
      // 合法六档之一，所以借用该条现有的档位（没有就用第一条的）来探，结论不受影响。
      const probe = senses.map((s, i) => ({
        ...s,
        level: s.level || (entry.senses[i] && entry.senses[i].level) || entry.difficulty || 'B1',
      }));
      const plan = planSetEntry(text, word, { senses: probe, checked });
      return {
        status: 200,
        body: {
          word,
          current,
          senses,
          checked,
          note: proposal.note,
          trace: grades.trace(word),
          pointers: glossPointers(store.readParsed().entries, senses, word),
          writeable: !plan.error,
          error: plan.error || null,
        },
      };
    },

    '/api/refactor/commit': async (req) => {
      const body = await readJson(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) throw httpError(400, 'badItems', 'items 必须是非空数组');
      return commitEntries(store, items);
    },

    // 任务三：档位复判。plan 只出清单不调模型；vote 给一条义项跑三次取平均；commit 一次写盘。
    '/api/level/plan': async (req) => {
      const body = await readJson(req);
      const words = Array.isArray(body.words) ? body.words : [];
      if (!words.length) throw httpError(400, 'badWords', 'words 必须是非空数组');
      const entries = readEntries(store).entries;
      const items = [];
      const missing = [];
      for (const raw of words) {
        const word = readWord({ word: raw });
        const entry = entries.find((e) => e.word === word);
        if (!entry) {
          missing.push(word);
          continue;
        }
        const referenceLevels = grades.describe(word);
        // 档位依据没有落进 markdown，只有生成那一刻才知道。能复判的近似判据是「这个词
        // 在参考词表里有没有东西可依」：levels 与 related 都空，当初那条档位就是 AI 自判的。
        items.push({
          word,
          chapter: entry.chapter,
          checked: entry.mastery === 'full',
          referenceLevels,
          trace: grades.trace(word),
          covered: referenceLevels.levels.length + referenceLevels.related.length,
          senses: entry.senses.map((s, i) => ({
            sense: i,
            level: s.level,
            definition: s.definition,
            chinese: s.chinese ?? null,
            example: s.example,
            checked: Boolean(s.checked),
          })),
        });
      }
      return { status: 200, body: { items, missing } };
    },

    // 定档：一次判一批义项，每条跑三次取平均（D28 起是唯一的定档路径，D30 起也是草稿与重构
    // 的定档路径，D37 起一次带多条）。每个目标两种形态：给了 definition 就是还没写进词表的
    // 那一条（草稿卡、重构预览），否则按 sense 序号取词表里的那条。
    '/api/level/vote': async (req, _url, signal) => {
      if (!ai) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const body = await readJson(req);
      const targets = Array.isArray(body.targets) ? body.targets : [];
      if (!targets.length) throw httpError(400, 'badTargets', 'targets 必须是非空数组');
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : currentSettings().model;
      // 词表只读一次：一批里可能有十几个词，逐条 readEntries 会把整张表反复解析。
      const entries = readEntries(store).entries;
      const items = targets.map((raw) => {
        const word = readWord(raw);
        const definition = typeof raw?.definition === 'string' ? raw.definition.trim() : '';
        const referenceLevels = grades.describe(word);
        const trace = grades.trace(word);
        if (definition) {
          return {
            word,
            sense: null,
            from: null,
            trace,
            referenceLevels,
            ask: { word, definition, example: typeof raw.example === 'string' ? raw.example.trim() : '', referenceLevels },
          };
        }
        const entry = entries.find((e) => e.word === word);
        if (!entry) throw httpError(404, 'wordNotFound', `未找到词头：${word}`);
        const index = raw.sense === undefined ? 0 : raw.sense;
        if (!Number.isInteger(index) || index < 0) throw httpError(400, 'badSense', 'sense 必须是非负整数');
        const sense = senseList(entry)[index];
        if (!sense) throw httpError(400, 'badSense', `义项序号超出范围：${index}`);
        return {
          word,
          sense: index,
          from: sense.level,
          trace,
          referenceLevels,
          ask: { word, definition: sense.definition || entry.definition, example: sense.example, referenceLevels },
        };
      });
      const out = await voteLevelBatch(items.map((it) => it.ask), model, signal);
      return {
        status: 200,
        body: {
          results: items.map((it, i) => ({
            word: it.word,
            sense: it.sense,
            from: it.from,
            trace: it.trace,
            referenceLevels: it.referenceLevels,
            ...out[i],
          })),
        },
      };
    },

    '/api/level/commit': async (req) => {
      const body = await readJson(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) throw httpError(400, 'badItems', 'items 必须是非空数组');
      return commitEntries(store, items);
    },

    '/api/session/start': (req) =>
      sessionCall(req, async (body) => {
        const state = await sessionRunner.start(body);
        return { state, current: sessionRunner.current(), study: sessionRunner.study() };
      }),

    '/api/session/study/next': (req) => sessionCall(req, () => sessionRunner.nextStudy()),

    '/api/session/answer': (req) => sessionCall(req, (body) => sessionRunner.answer(body)),

    '/api/session/next': (req) => sessionCall(req, () => sessionRunner.advance()),

    '/api/session/skip': (req) => sessionCall(req, (body) => sessionRunner.skip(body.word, body.sense)),

    '/api/session/reveal': (req) => sessionCall(req, (body) => sessionRunner.reveal(body.word)),

    '/api/session/lang': (req) => sessionCall(req, (body) => sessionRunner.setLang(body.lang)),

    '/api/session/pause': (req) => sessionCall(req, () => sessionRunner.pause()),

    '/api/session/resume': (req) =>
      sessionCall(req, async () => {
        const res = await sessionRunner.resume();
        return { ...res, state: sessionRunner.status(), current: sessionRunner.current(), study: sessionRunner.study() };
      }),

    '/api/session/preview': (req) => sessionCall(req, () => sessionRunner.preview()),

    '/api/session/commit': (req) => sessionCall(req, () => sessionRunner.commit()),

    '/api/session/abort': (req) => sessionCall(req, () => sessionRunner.abort()),

    // 四键自评：往日志追加一行，然后回下一张该见的卡——按下去就得立刻见到东西（D33 的教训）。
    '/api/srs/rate': async (req) => {
      const body = await readJson(req);
      const word = readWord(body);
      const sense = body.sense;
      if (!Number.isInteger(sense) || sense < 0) throw httpError(400, 'badSense', 'sense 必须是非负整数');
      if (!GRADES.includes(body.grade)) throw httpError(400, 'badGrade', 'grade 只能是 1/2/3/4');
      const parsed = store.readParsed();
      const entry = byWord(parsed, word);
      if (!entry || !entry.senses[sense]) throw httpError(404, 'senseNotFound', `词表里没有 ${word} 的第 ${sense + 1} 条义项`);
      await sync.appendLog({ id: logId(), ts: Date.now(), w: entry.word, s: sense, g: body.grade });
      const book = todayBook();
      return { status: 200, body: { ok: true, day: book.day, card: book.due[0] || null, counts: book.counts } };
    },

    // 可标记掌握：一次写盘一份备份（D15 的老规矩，逐条写会攒出几十份备份且没法回看）。
    '/api/srs/promote': async (req) => {
      const body = await readJson(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) throw httpError(400, 'emptyPromotions', '要标记的清单是空的');
      const grouped = new Map();
      for (const it of items) {
        const word = readWord({ word: it?.word });
        const sense = it?.sense;
        if (!Number.isInteger(sense) || sense < 0) throw httpError(400, 'badSense', 'sense 必须是非负整数');
        const key = word.toLowerCase();
        if (!grouped.has(key)) grouped.set(key, { word, senses: [] });
        grouped.get(key).senses.push(sense);
      }
      return store.enqueue(() => {
        const text = store.readFile();
        const edits = [];
        const failed = [];
        let changed = 0;
        for (const { word, senses } of grouped.values()) {
          const plan = planSetSensesChecked(text, word, senses.map((index) => ({ index, checked: true })));
          if (plan.error) {
            failed.push({ word, reason: plan.error.code });
            continue;
          }
          if (plan.noop) continue;
          edits.push(...plan.edits);
          changed += senses.length;
        }
        if (!edits.length) return { status: 200, body: { changed, failed, backup: null, today: todayBook() } };
        const { backup } = store.writeWithBackup(applyEdits(text, edits));
        return { status: 200, body: { changed, failed, backup, today: todayBook() } };
      });
    },

    // 周末产出：一次一批送判（D70 ⑤），写对了的那几个词顺手把档位落到 2。
    '/api/writing/judge': async (req, _url, signal) => {
      if (!ai) throw httpError(503, 'aiUnavailable', '服务端未配置模型');
      const body = await readJson(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) throw httpError(400, 'badItems', 'items 必须是非空数组');
      const parsed = store.readParsed();
      const rows = [];
      for (const it of items) {
        const word = readWord({ word: it?.word });
        const entry = byWord(parsed, word);
        const sense = Number.isInteger(it?.sense) && it.sense >= 0 ? it.sense : 0;
        const s = entry?.senses?.[sense] || entry?.senses?.[0];
        if (!s) throw httpError(404, 'senseNotFound', `词表里没有 ${word}`);
        const sentence = typeof it.sentence === 'string' ? it.sentence.trim() : '';
        if (!sentence) throw httpError(400, 'badSentence', '每个词都要交一句英文');
        rows.push({ word: entry.word, sense, sentence, definition: s.definition, example: s.example });
      }
      const lang = body.lang === 'en' ? 'en' : currentSettings().lang === 'en' ? 'en' : 'zh';
      const { results } = await ai.produceEntry(rows, { model: body.model, lang, signal });
      const judged = results.map((r, i) => (r ? r : { word: rows[i].word, sense: rows[i].sense, pass: false, level: null, reason: '', suggestion: '', unparsed: true }));
      const winners = judged.filter((r) => r.pass).map((r) => r.word);
      const wrote = winners.length ? await setWritingLevels(winners) : { changed: 0, backup: null };
      return { status: 200, body: { results: judged, changed: wrote.changed, backup: wrote.backup, usage: ai.usage() } };
    },

    // 档位与批注各改各的：批注归人，工具走到这儿也只是把那一行换成你给的文本。
    '/api/writing/set': async (req) => {
      const body = await readJson(req);
      const word = readWord(body);
      if (body.level === undefined && body.note === undefined) throw httpError(400, 'badWriting', 'level 与 note 至少给一个');
      if (body.level !== undefined && !WRITING_LEVELS.includes(body.level)) throw httpError(400, 'badLevel', '档位只能是 1/2/3');
      if (body.note !== undefined && typeof body.note !== 'string') throw httpError(400, 'badNote', '批注必须是字符串');
      return writingStore.enqueue(() => {
        const text = readSide(writingFile());
        let cur = text;
        let changed = 0;
        let block = null;
        if (body.level !== undefined) {
          const plan = planWritingLevel(cur, word, body.level, todayStr(clock()));
          if (plan.error) throw httpError(400, plan.error.code, plan.error.message, plan.error.details);
          if (!plan.noop) {
            cur = applyWritingEdits(cur, plan.edits);
            changed += 1;
          }
          block = plan.block || null;
        }
        if (body.note !== undefined) {
          const plan = planWritingNote(cur, word, body.note);
          if (plan.error) throw httpError(400, plan.error.code, plan.error.message, plan.error.details);
          if (!plan.noop) {
            cur = applyWritingEdits(cur, plan.edits);
            changed += 1;
          }
        }
        if (!changed) {
          const b = findWritingBlock(parseWriting(cur || text), word);
          return { status: 200, body: { ok: true, block: b, backup: null } };
        }
        const { backup } = writingStore.writeWithBackup(cur);
        const after = parseWriting(cur);
        if (after.errors.length) {
          throw httpError(500, 'writingBroken', '写完之后产出清单读不过了', { errors: after.errors.slice(0, 5) });
        }
        return { status: 200, body: { ok: true, block: findWritingBlock(after, word), backup } };
      });
    },

    '/api/settings': async (req) => {
      const body = await readJson(req);
      // 词表路径必须指向一个真实文件；存绝对路径，免得相对路径跟着工作目录漂。
      if (body && typeof body === 'object' && !Array.isArray(body) && 'vocabFile' in body) {
        const raw = body.vocabFile;
        if (typeof raw === 'string' && raw.trim()) {
          const abs = path.resolve(raw.trim());
          const problem = vocabFileProblem(abs);
          if (problem) throw httpError(400, 'badVocabFile', problem);
          body.vocabFile = abs;
        }
      }
      const out = settingsStore.patch(body);
      if (out.error) throw httpError(400, out.error.code, out.error.message);
      return { status: 200, body: getRoutes['/api/settings'](req).body };
    },

    // 弹系统文件框选一份词表（Windows 桌面专用，D47）：只有回环请求能用——弹窗出现在
    // 运行服务这台电脑的桌面上，LAN 上的手机触发会弹在主人看不见的地方。取消返回 path: null。
    // 只负责「选」，不写盘：前端拿到路径再走保存流程，或另调 /api/vocab/import 把它导入。
    '/api/pick-file': async (req) => {
      if (process.platform !== 'win32') throw httpError(501, 'notSupported', '此平台不支持服务端文件对话框');
      if (!isLoopbackRequest(req)) throw httpError(403, 'localOnly', '文件对话框只会弹在运行服务这台电脑上');
      const picked = await pickWindowsFile();
      return { status: 200, body: { path: picked } };
    },

    // 直接读写外部文件（D48）：把词表切到**任意一个已有的 .md**——手机上「选取词表文件…」
    // 选中哪个就用哪个（原地读、原地写），放进 Syncthing 同步的文件夹即可自动同步。
    // 空文件按「把当前词表写过去，以后就用这个文件」处理；内容解析不过的原样拒收；
    // 读不了/写不进的（没权限、云盘位置）报 externalDenied，前端据此提示去开「所有文件访问」。
    '/api/vocab/use-file': async (req) => {
      const body = await readJson(req);
      const raw = typeof body?.path === 'string' ? body.path.trim() : '';
      if (!raw) throw httpError(400, 'badPath', 'path 不能为空');
      const target = path.resolve(raw);
      let stat;
      try {
        stat = fs.statSync(target);
      } catch {
        throw httpError(400, 'badPath', `找不到这个文件：${target}`);
      }
      if (!stat.isFile()) throw httpError(400, 'badPath', `这不是一个文件：${target}`);
      if (target === currentSettings().vocabFile) {
        return { status: 200, body: { stats: store.readParsed().stats, vocabFile: target, copied: false } };
      }
      let text;
      try {
        text = fs.readFileSync(target, 'utf8');
      } catch (e) {
        throw httpError(400, 'externalDenied', `读不了这个文件（${e.code || e.message}）：若它在共享存储里，先在系统设置里允许「所有文件访问」`);
      }
      // 写权限用「同目录建个临时文件再删」来探：store 写盘也是同目录临时文件 + 改名
      try {
        const probe = path.join(path.dirname(target), `.vocabapp-write-test-${process.pid}`);
        fs.writeFileSync(probe, 'ok', 'utf8');
        fs.unlinkSync(probe);
      } catch (e) {
        throw httpError(400, 'externalDenied', `这个位置写不进去（${e.code || e.message}）：先在系统设置里允许「所有文件访问」`);
      }
      let copied = false;
      if (!text.trim()) {
        // 空文件（在新位置先建了个空 md 再选进来是常见用法）：把当前词表写过去
        text = store.readFile();
        fs.writeFileSync(target, text, 'utf8');
        copied = true;
      }
      const { stats, errors } = parse(text);
      if (errors.length) {
        throw httpError(400, 'parseErrors', '这份文件不是能解析的词表（是不是选错了文件？）', errors.slice(0, 20));
      }
      const patched = settingsStore.patch({ vocabFile: target });
      if (patched.error) throw httpError(400, patched.error.code, patched.error.message);
      return { status: 200, body: { stats, vocabFile: target, copied } };
    },

    // 切回应用内部词表（D48）：手机上从外部文件回到沙盒那份。内部那份**原样用**——不把当前
    // 内容搬过去（要搬内容有「从文件导入并替换…」，从外部文件切过来时也照旧走 /api/vocab/use-file）。
    // 还没这个文件（比如首次启动前）就建一份空的；解析不过的原样拒收、不动设置。
    // 桌面版的词表路径是自己填的，没有「内部」这一说 → 501。
    '/api/vocab/use-internal': () => {
      if (!internalVocabFile) throw httpError(501, 'notSupported', '这个部署没有「应用内部词表」');
      const target = path.resolve(internalVocabFile);
      const exists = fs.existsSync(target);
      const { stats, errors } = parse(exists ? fs.readFileSync(target, 'utf8') : '');
      if (errors.length) {
        throw httpError(400, 'parseErrors', '应用内部那份词表解析不过，先修好它，或用「从文件导入并替换…」整表写入', errors.slice(0, 20));
      }
      if (!exists) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, '', 'utf8');
      }
      if (target !== currentSettings().vocabFile) {
        const patched = settingsStore.patch({ vocabFile: target });
        if (patched.error) throw httpError(400, patched.error.code, patched.error.message);
      }
      return { status: 200, body: { stats, vocabFile: target } };
    },

    // 整表导入：整份 Markdown 替换当前词表。先解析后写盘——解析不过的文件一个字节都不落，
    // 写盘前照例备份，导坏了能从备份里找回来。
    '/api/vocab/import': async (req) => {
      const body = await readJson(req);
      const text = typeof body?.text === 'string' ? body.text : null;
      if (text === null) throw httpError(400, 'badText', 'text 必须是字符串');
      if (!text.trim()) throw httpError(400, 'badText', '导入的内容是空的');
      const { stats, errors } = parse(text);
      if (errors.length) {
        throw httpError(400, 'parseErrors', '导入的词表解析失败，未写入', errors.slice(0, 20));
      }
      return store.enqueue(() => {
        const { backup } = store.writeWithBackup(text);
        return { status: 200, body: { stats, backup } };
      });
    },

    // 设备迁移（D46）：吃一份 .vocabpack，把「密钥 / 设置 / 词表」三块各自与本地比对，
    // 有冲突（两边不同且都不是空）就把两版内容一起摆出来，让前端画 diff、逐项来选。
    // 不做任何合并猜测：词表按章节行（`### X`）对齐，模型/提示词按语义拆分，密钥按名字。
    '/api/migrate/import': async (req) => {
      const body = await readJson(req);
      const pack = body?.pack;
      if (!pack || typeof pack !== 'object' || Array.isArray(pack) || pack.kind !== 'vocabapp-pack') {
        throw httpError(400, 'badPack', '这不是 VocabApp 导出的设备包');
      }
      if (pack.version !== 1) throw httpError(400, 'badPack', `设备包版本不认识：${pack.version}`);
      // 哪几块参与导入由前端的第一步勾选决定（默认全选）
      const wants = (name) => body?.parts?.[name] !== false;

      // ---- 词表：按章节行对齐 ----
      const sections = (text) => {
        const map = new Map();
        let current = '';
        const chunks = String(text ?? '').split(/\r?\n/);
        for (const line of chunks) {
          const m = /^### (.+)$/.exec(line);
          if (m) current = m[1].trim();
          if (!map.has(current)) map.set(current, []);
          map.get(current).push(line);
        }
        for (const [k, v] of map) map.set(k, v.join('\n').replace(/\n+$/, ''));
        return map;
      };
      const localVocab = store.readFile();
      // 设备包分两半的说法到此为止：pack 就是完整的一份（keys + settings + vocabText）。
      const remoteVocabRaw = typeof pack.vocabText === 'string' && pack.vocabText.trim() ? pack.vocabText : null;
      const remoteVocab = remoteVocabRaw && remoteVocabRaw.trim() ? remoteVocabRaw : null;
      let vocab = null;
      if (wants('vocab') && remoteVocab !== null) {
        if (remoteVocab === localVocab) {
          vocab = { state: 'same', localText: localVocab, remoteText: remoteVocab };
        } else {
          const ls = sections(localVocab);
          const rs = sections(remoteVocab);
          const names = new Set([...ls.keys(), ...rs.keys()]);
          const entries = [];
          for (const name of names) {
            const l = ls.get(name) ?? null;
            const r = rs.get(name) ?? null;
            if (l === r) {
              entries.push({ section: name, state: 'same', localText: l, remoteText: r });
            } else if (l !== null && r !== null) {
              entries.push({ section: name || '（文件开头）', state: 'conflict', localText: l, remoteText: r });
            } else {
              entries.push({ section: name || '（文件开头）', state: 'one-sided', localText: l, remoteText: r });
            }
          }
          vocab = { state: entries.some((e) => e.state === 'conflict') ? 'conflict' : 'differs', entries, localText: localVocab, remoteText: remoteVocab };
        }
      }

      // ---- 设置：按字段语义拆分（不是整段比对象）----
      const localSettings = settingsStore.get().settings;
      // 远端设置按默认值补齐：设备包来自一次完整导出，字段本应齐全；缺的按「还是默认值」算，
      // 免得把手写包里的缺字段当成「远端要清空这项」。
      const remoteSettings = pack.settings && typeof pack.settings === 'object'
        ? { ...DEFAULTS, ...pack.settings, prompts: { ...DEFAULTS.prompts, ...(pack.settings.prompts || {}) } }
        : null;
      let settings = null;
      if (wants('settings') && remoteSettings) {
        const fields = [];
        const push = (field, label, localValue, remoteValue, { multi = false } = {}) => {
          const same = JSON.stringify(localValue ?? null) === JSON.stringify(remoteValue ?? null);
          // 「空」= null / undefined / 空数组 / 全 null 的对象（提示词那组两边都可能只写了一半）：
          // 一边空、另一边有值算单边（直接搬），两边都有值且不同才算冲突。
          const empty = (v) => {
            if (v === null || v === undefined) return true;
            if (multi && Array.isArray(v) && !v.length) return true;
            if (v && typeof v === 'object' && !Array.isArray(v)) return Object.values(v).every((x) => x === null || x === undefined);
            return false;
          };
          let state = 'same';
          if (!same) state = empty(localValue) ? 'one-sided' : empty(remoteValue) ? 'one-sided' : 'conflict';
          // 单边时该采用哪边由这里一次判好（前端只照着摆勾选框，不自己再判一遍「空」——
          // 空数组、全 null 的提示词都算空，前端拿 null 判会漏掉这两种，模型候选就永远搬不过来）
          fields.push({ field, label, state, localValue: localValue ?? null, remoteValue: remoteValue ?? null, multi, takeRemote: state === 'one-sided' ? empty(localValue) : null });
        };
        push('model', '默认模型', localSettings.model, remoteSettings.model);
        push('extraModels', '模型候选', localSettings.extraModels || [], remoteSettings.extraModels || [], { multi: true });
        push('prompts', '提示词覆盖', localSettings.prompts || {}, remoteSettings.prompts || {});
        push('lang', '反馈语言', localSettings.lang, remoteSettings.lang);
        push('theme', '主题', localSettings.theme, remoteSettings.theme);
        push('port', '端口', localSettings.port, remoteSettings.port);
        push('lanAccess', '局域网访问', localSettings.lanAccess, remoteSettings.lanAccess);
        // 词表路径不参与迁移：各设备各自一份（手机是沙盒、电脑是库里那份），搬过去只会把本机弄坏
        settings = { state: fields.some((f) => f.state === 'conflict') ? 'conflict' : fields.some((f) => f.state === 'one-sided') ? 'differs' : 'same', fields };
      }

      // ---- 密钥：按名字，只报名字、有无与长度差，永不回显值 ----
      const localKeyVals = config.readKeys();
      const remoteKeyVals = pack.keys && typeof pack.keys === 'object' && !Array.isArray(pack.keys) ? pack.keys : {};
      let keys = null;
      if (wants('keys') && Object.keys(remoteKeyVals).length) {
        const entries = [];
        for (const name of new Set([...Object.keys(localKeyVals), ...Object.keys(remoteKeyVals)])) {
          const l = Object.prototype.hasOwnProperty.call(localKeyVals, name);
          const r = Object.prototype.hasOwnProperty.call(remoteKeyVals, name);
          const same = l && r && String(localKeyVals[name]) === String(remoteKeyVals[name]);
          entries.push({
            name,
            state: same ? 'same' : l && r ? 'conflict' : 'one-sided',
            local: l,
            remote: r,
            // 值不能看，给个长度提示：长度不同基本就是换了把钥匙
            localLen: l ? String(localKeyVals[name]).length : null,
            remoteLen: r ? String(remoteKeyVals[name]).length : null,
          });
        }
        keys = { state: entries.some((e) => e.state === 'conflict') ? 'conflict' : entries.some((e) => e.state === 'one-sided') ? 'differs' : 'same', entries };
      }

      return { status: 200, body: { vocab, settings, keys } };
    },

    // 迁移的写盘步（D46）：前端在冲突面板里逐项选完，把最终结果交回来一次写。
    // 词表原文整份替换（写前解析校验 + 备份）；密钥与设置逐名字/逐字段合并——**先密钥后设置**：
    // 模型候选的 keyName 必须能在本机找到，同一包里带过来的密钥得先落盘，整套模型信息才配得齐。
    '/api/migrate/commit': async (req) => {
      const body = await readJson(req);
      const out = {};
      if (body?.keys && typeof body.keys === 'object' && !Array.isArray(body.keys)) {
        const entries = Object.entries(body.keys);
        for (const [name, value] of entries) {
          if (!/^[A-Za-z0-9_]+$/.test(name)) throw httpError(400, 'badKeyName', `密钥名只能用字母、数字和下划线：${name}`);
          if (typeof value !== 'string' || !value.trim()) throw httpError(400, 'badKeyName', `${name} 的值不能为空`);
        }
        if (config.keysFile) {
          const keysStore = createStateFile({ file: config.keysFile });
          const current = keysStore.read() || {};
          for (const [name, value] of entries) current[name] = value.trim();
          keysStore.write(current);
        } else {
          // 桌面版第一次导入密钥：生成项目目录里的 keys.json（config 会自动认出它），
          // .env 本体一个字节都不动（D16「工具绝不写 .env」保持成立）。
          const fallback = path.join(config.dir, 'keys.json');
          const keysStore = createStateFile({ file: fallback });
          const current = keysStore.read() || {};
          for (const [name, value] of entries) current[name] = value.trim();
          keysStore.write(current);
          out.keysFile = fallback;
        }
        out.keys = Object.keys(config.readKeys()).sort();
      }
      if (body?.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
        const patched = settingsStore.patch(body.settings);
        if (patched.error) throw httpError(400, patched.error.code, patched.error.message);
        out.settings = patched.settings;
      }
      if (typeof body?.vocabText === 'string' && body.vocabText.trim()) {
        const { errors, stats } = parse(body.vocabText);
        if (errors.length) throw httpError(400, 'parseErrors', '词表解析失败，未写入', errors.slice(0, 20));
        out.vocab = await store.enqueue(() => {
          const { backup } = store.writeWithBackup(body.vocabText);
          return { stats, backup };
        });
      }
      return { status: 200, body: out };
    },

    // 立即同步。失败不抛：run() 把上一次的结果与错误都收进状态里（芯片要显示它们），
    // 所以这里照常 200，前端读 lastResult / lastError。只有参数不对才走错误码。
    '/api/sync/run': async (req) => {
      const body = await readJson(req);
      const first = body.first === null ? undefined : body.first;
      if (first !== undefined && !['remote', 'local', 'merge'].includes(first)) {
        throw httpError(400, 'badFirst', 'first 只能是 remote、local 或 merge');
      }
      return { status: 200, body: await sync.run({ reason: 'manual', first }) };
    },

    // 逐词拍板一处冲突：ours 留本机那版、theirs 采用远端那版（某一边为空就是删除）。
    // 这是四条路由里唯一「冲突已经不存在」会真实发生的一条（浮层开着的时候后台又同步过一轮），
    // 所以 404 要单独认。
    '/api/sync/resolve': async (req) => {
      const body = await readJson(req);
      const word = readWord(body);
      if (body.side !== 'ours' && body.side !== 'theirs') throw httpError(400, 'badSide', 'side 只能是 ours 或 theirs');
      try {
        return { status: 200, body: await sync.resolve({ word, side: body.side }) };
      } catch (e) {
        throw e.status ? e : syncHttpError(e);
      }
    },

    // 测试连接：只探仓库与密钥认不认，一个文件都不动。设置页可以把还没保存的那份填进来试。
    '/api/sync/test': async (req) => {
      const body = await readJson(req);
      const over = {};
      for (const k of ['repo', 'branch', 'keyName']) {
        if (typeof body[k] === 'string' && body[k].trim()) over[k] = body[k].trim();
      }
      try {
        return { status: 200, body: await sync.test(over) };
      } catch (e) {
        throw e.status ? e : syncHttpError(e);
      }
    },

    // 密钥值管理（移动版专用，D45）：桌面版的密钥在 .env 里，由用户手工维护、工具绝不写；
    // 移动版没有可编辑的 .env，密钥值放应用沙盒的 keys.json，这里只写不读——
    // 密钥值永远不会出现在任何响应里。
    '/api/keys': async (req) => {
      if (!config.keysFile) throw httpError(501, 'notSupported', '此部署的密钥在 .env 里，请在服务器上手工维护');
      const body = await readJson(req);
      const input = body?.keys;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpError(400, 'badKeys', 'keys 必须是对象');
      const entries = Object.entries(input);
      if (!entries.length) throw httpError(400, 'badKeys', 'keys 不能为空');
      for (const [name, value] of entries) {
        if (!/^[A-Za-z0-9_]+$/.test(name)) throw httpError(400, 'badKeyName', `密钥名只能用字母、数字和下划线：${name}`);
        if (typeof value !== 'string' || !value.trim()) throw httpError(400, 'badKeyName', `${name} 的值不能为空`);
      }
      const keysStore = createStateFile({ file: config.keysFile });
      const current = keysStore.read() || {};
      for (const [name, value] of entries) current[name] = value.trim();
      keysStore.write(current);
      return { status: 200, body: { keyNames: Object.keys(config.readKeys()).sort() } };
    },

  };

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return sendError(res, 400, 'badUrl', '请求路径不合法');
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendError(res, 400, 'badUrl', '请求路径不合法');
    }

    if (!pathname.startsWith('/api/')) return serveStatic(pathname === '/' ? 'index.html' : pathname.slice(1), res);

    const table = req.method === 'GET' ? getRoutes : req.method === 'POST' ? postRoutes : null;
    if (!table) return sendError(res, 405, 'methodNotAllowed', `${pathname} 不支持 ${req.method}`);
    if (!table[pathname]) {
      const known = getRoutes[pathname] || postRoutes[pathname];
      return sendError(res, known ? 405 : 404, known ? 'methodNotAllowed' : 'notFound', known ? `${pathname} 只接受 POST 或 GET` : `未知接口：${pathname}`);
    }

    // 一批定档/重构要跑几十上百次上游调用，界面上的「终止」就是把这条连接关掉。连接一断就
    // 把信号往下传，让还在等上游的那些 fetch 一起停手——不然它们会接着烧到有结果为止。
    const client = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) client.abort();
    });

    try {
      const out = await table[pathname](req, url, client.signal);
      // 改动即同步（D68）：每次 POST 完比一次本机与 base 的指纹，脏了才排防抖。判据在 sync 里，
      // 没脏连请求都不发，所以这里对读接口和「立即同步」本身也都是白比一次。
      if (req.method === 'POST') sync.touch();
      // raw 响应（整表导出这类要带附件头的）绕过 JSON 封装，按调用方给的头原样下发
      if (out.raw) {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(out.status, {
          'content-type': 'text/markdown; charset=utf-8',
          'cache-control': 'no-store',
          ...(out.headers || {}),
        });
        res.end(out.body);
      } else {
        sendJsonGz(req, res, out.status, out.body);
      }
    } catch (e) {
      if (e.status) sendError(res, e.status, e.code, e.message, e.details);
      else sendError(res, 500, 'internal', e.message);
    }
  });
  // 交出去让调用方决定什么时候开始跑后台同步（启动一次 + 定时兜底），测试里可以不启。
  server.sync = sync;
  return server;
}

// 找「真正对外的那个 IPv4」：UDP connect 不发包，只是让内核挑出口网卡，拿到的就是手机要用的地址。
// 按网卡顺序取第一个不行——本机 vgate0（虚拟机网卡）就排在 Wi-Fi 前面，手机照着敲连不上。
function primaryIPv4() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (ip) => {
      try {
        sock.close();
      } catch {}
      resolve(ip);
    };
    sock.once('error', () => done(null));
    try {
      sock.connect(53, '223.5.5.5', () => done(sock.address().address));
      setTimeout(() => done(null), 500);
    } catch {
      done(null);
    }
  });
}

// 移动版入口由 mobile-main.cjs 拉起（它先把数据路径指进应用沙盒、设 VOCAB_MOBILE=1）；
// 桌面版仍按「node server.js 直接运行」判定。
if (process.env.VOCAB_MOBILE === '1' || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const config = loadConfig();
  const settings = createSettings({
    stateFile: createStateFile({ file: config.settingsFile }),
    // 移动版能在运行期加密钥（/api/keys），keyNames 用取值函数，每次校验现读
    keyNames: () => Object.keys(config.readKeys()),
  });

  // 移动版（D45）：数据都在应用沙盒的 dataPath 里。首次启动还没有词表路径时，
  // 给它一个默认值并在缺文件时建一份空词表——安卓上用户没法手填路径，也 browse 不了文件系统。
  // 这个路径也是「应用内部词表」的唯一来源：切到外部文件之后，设置页靠它切回来。
  const internalVocabFile = process.env.VOCAB_DATA_DIR ? path.join(process.env.VOCAB_DATA_DIR, 'Vocabulary.md') : null;
  if (process.env.VOCAB_MOBILE === '1' && internalVocabFile) {
    if (!settings.get().settings.vocabFile) settings.patch({ vocabFile: internalVocabFile });
    if (!fs.existsSync(internalVocabFile)) fs.writeFileSync(internalVocabFile, '', 'utf8');
  }

  // 每个请求都按设置里的当前值找目标：设置页改完保存就立刻生效，不用重启。
  const store = createStore({
    file: () => settings.get().settings.vocabFile,
    backupDir: config.backupDir,
  });

  // 路径没填或文件不在，只是警告并照常起服务——否则你就进不了设置页去改它。
  // 词表本身解析坏了仍旧拒绝启动，那是数据问题，不该带着坏数据跑。
  const checked = (() => {
    const p = settings.get().settings.vocabFile;
    if (!p) return { level: 'warn', message: '还没设置词表路径，去「设置」里填一个' };
    if (!fs.existsSync(p)) return { level: 'warn', message: `词表文件不存在：${p}` };
    try {
      const { stats } = store.selfCheck();
      return {
        level: 'ok',
        message: `${stats.total} 条 · ${stats.senses.total} 条义项 · 完全掌握 ${stats.full} 词 · 部分掌握 ${stats.partial} 词 · 已掌握 ${stats.senses.checked} 义项`,
      };
    } catch (e) {
      return { level: 'bad', message: e.message };
    }
  })();
  if (checked.level === 'ok') console.log(`词表自检通过：${checked.message}`);
  else if (checked.level === 'warn') console.log(`词表自检跳过：${checked.message}`);
  else {
    console.error(`启动失败：${checked.message}`);
    process.exit(1);
  }

  const ai = createAi({
    getDefaultModel: () => settings.get().settings.model,
    getPrompts: () => settings.get().settings.prompts,
    getEndpoints: () => modelEndpoints({ settings: settings.get().settings, keys: config.readKeys() }),
  });
  // 端口与访问范围在设置里（D44）：settings.json 的 port 与 lanAccess，改完要重启才生效——
  // listen 只在启动时发生一次。lanAccess 开着监听 0.0.0.0，同一网络里的手机就能打开；
  // 服务没有鉴权，这个口只该开在自家网络里。
  const current = settings.get();
  const port = current.settings.port;
  const host = current.settings.lanAccess ? '0.0.0.0' : '127.0.0.1';
  const app = createApp({ store, config, ai, settingsStore: settings, internalVocabFile });
  app.listen(port, host, () => {
    // 后台同步从服务起来那刻开始：3 秒后跑一次，之后每 20 秒兜一次外部编辑（Obsidian 手改）。
    app.sync.start();
    console.log(`VocabApp 已就绪：http://127.0.0.1:${port}`);
    if (current.settings.lanAccess) {
      const ips = Object.values(os.networkInterfaces())
        .flat()
        .filter((a) => a && a.family === 'IPv4' && !a.internal)
        .map((a) => a.address);
      primaryIPv4().then((primary) => {
        const main = primary || ips[0];
        const others = ips.filter((ip) => ip !== main);
        console.log(`局域网访问已开启：同一网络里的设备用 http://${main || '<本机IP>'}:${port} 打开（服务没有密码，别在公共网络开）`);
        // 出口网卡猜错时（比如手机连的是另一张网卡），这一行里的地址可以挨个试
        if (others.length) console.log(`其他网卡地址：${others.map((ip) => `http://${ip}:${port}`).join('、')}`);
      });
    }
    console.log(`数据源：${current.settings.vocabFile || '（还没设置，请在设置页填词表路径）'}`);
    console.log(`生效模型：${current.settings.model || '（未设置，请在设置页选择）'}${current.error ? '（settings.json 读取出错，已用默认值）' : ''}`);
    if (!Object.keys(config.readKeys()).length) console.log('提示：还没有任何密钥，加词与判定暂不可用');
  });
}
