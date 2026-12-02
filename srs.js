import { sortKey } from './vocab.js';

// 复习改版（§7.4 ①）的纯核心：复习日志的解析与回放、间隔调度、每日新词、可标记掌握。
// 不碰文件、不碰网络——读写盘在 server 接线层（日志追加走 sync.appendLog 的队列），
// 这一层只保证：同一份日志，任何设备任何时间回放，算出同一个调度。
//
// 日志一行一个 JSON：{ id, ts, w, s, g }
//   id 唯一（写入时生成）· ts 毫秒时间戳 · w 词头 · s 义项序号（与 session 的 word#sense 同口径）· g 评分 1–4
// 评分四档：1 重来 · 2 困难 · 3 一般 · 4 轻松。日志只追加，同步按 id 取并集（mergeLog）。

const DAY = 86_400_000;
const RELEARN_MS = 10 * 60_000; // 重来：10 分钟后再见，同一天内能碰到
const FIRST = { 2: 1, 3: 3, 4: 7 }; // 首评间隔（天）
const MULT = { 2: 1.2, 3: 2.2, 4: 2.8 }; // 连评倍率
const MIN_DAYS = 1; // 困难的倍率下限
export const PROMOTE_DAYS = 30; // 间隔到 30 天且最近一次 ≥ 一般 → 可标记掌握
const VALID_G = new Set([1, 2, 3, 4]);

export function parseLog(text) {
  const entries = [];
  const invalid = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      invalid.push(line);
      continue;
    }
    const ts = typeof o?.ts === 'number' ? o.ts : Date.parse(o?.ts);
    if (o && typeof o === 'object' && typeof o.id === 'string' && o.id && typeof o.w === 'string' && Number.isInteger(o?.s) && o.s >= 0 && VALID_G.has(o.g) && Number.isFinite(ts)) {
      entries.push({ id: o.id, ts, w: o.w, s: o.s, g: o.g });
    } else {
      invalid.push(line);
    }
  }
  return { entries, invalid };
}

// 回放：按时间顺序逐条重算每个 词#义项 的状态。重来清空连击（下次好评从首评间隔重来），
// 好评按倍率放大间隔。返回 Map，键是 `${小写词头}#${义项}`，值含到期时间与当前间隔。
export function replay(entries) {
  const sorted = [...entries].sort((a, b) => a.ts - b.ts);
  const states = new Map();
  for (const e of sorted) {
    const key = `${e.w.toLowerCase()}#${e.s}`;
    const st = states.get(key) || { w: e.w, s: e.s, rated: 0, streak: 0, intervalDays: 0, dueAt: 0, lastTs: 0, lastG: 0 };
    st.w = e.w;
    st.rated += 1;
    st.lastTs = e.ts;
    st.lastG = e.g;
    if (e.g === 1) {
      st.streak = 0;
      st.intervalDays = 0;
      st.dueAt = e.ts + RELEARN_MS;
    } else {
      const days = st.streak === 0 ? FIRST[e.g] : Math.max(MIN_DAYS, st.intervalDays * MULT[e.g]);
      st.streak += 1;
      st.intervalDays = days;
      st.dueAt = e.ts + days * DAY;
    }
    states.set(key, st);
  }
  return states;
}

// 到期的卡：dueAt ≤ now，按到期时间排（最早欠的先还）。
export function dueCards(states, now) {
  const out = [];
  for (const st of states.values()) if (st.dueAt <= now) out.push(st);
  out.sort((a, b) => a.dueAt - b.dueAt || sortKey(a.w).localeCompare(sortKey(b.w)) || a.s - b.s);
  return out;
}

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 每日新词：按日期做种子的确定性抽取。两台设备同一天、同一个池子，抽出来的是同一批——
// 不需要互相通信，词表和日志本来就同步。池子不足 k 个就全给。返回按字母序排好的词头。
export function newPicks(pool, dateStr, k = 5) {
  const sorted = [...new Set(pool)].sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || a.localeCompare(b));
  if (sorted.length <= k) return sorted;
  const rand = mulberry32(hashSeed(String(dateStr)));
  const idx = sorted.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx.slice(0, k).map((i) => sorted[i]).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
}

// 可标记掌握：间隔到 30 天以上、最近一次至少「一般」、而且还没勾上（勾上的不再打扰）。
// isChecked 由调用方给（读当前词表的义项勾选状态）。
export function promotions(states, isChecked) {
  const out = [];
  for (const st of states.values()) {
    if (st.intervalDays >= PROMOTE_DAYS && st.lastG >= 3 && !isChecked(st.w, st.s)) out.push(st);
  }
  out.sort((a, b) => sortKey(a.w).localeCompare(sortKey(b.w)) || a.s - b.s);
  return out;
}
