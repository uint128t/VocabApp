import { sortKey, applyEdits } from './vocab.js';

// 产出清单 `Vocabulary.writing.md` 的纯字符串层（§2.8 / D70）。
// 一条词头一段，段里最多两行：档位行归工具写，批注行归人写，工具永不覆盖。
// 这一层不碰文件也不碰网络：读写盘一律在 server，落盘复用 vocab.js 的 applyEdits，
// 与词表同一套外科手术式手法——解析器不认识的行不动，手写的段落不会被整份重写吃掉。

export const LEVELS = [1, 2, 3];

const HEAD = /^## (\S(?:.*\S)?)$/;
const LEVEL_LINE = /^- 档 ([123])(?: · 上次 (\d{4}-\d{2}-\d{2}))?$/;
const NOTE_LINE = /^- 批注：(.*)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const err = (code, message, details) => ({ error: { code, message, ...(details ? { details } : {}) } });

export function todayStr(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 周末判定：周六周日练产出、不抽新词（D70 ①）。通知与界面都读这一个口径。
export function dayKind(now = Date.now()) {
  const dow = new Date(now).getDay();
  return dow === 0 || dow === 6 ? 'weekend' : 'weekday';
}

function blockLines({ word, level, date, note }) {
  const out = [`## ${word}`];
  if (level) out.push(`- 档 ${level}${date ? ` · 上次 ${date}` : ''}`);
  if (note !== null && note !== undefined) out.push(`- 批注：${note}`);
  return out;
}

export function parse(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const blocks = [];
  const errors = [];
  const seen = new Map();
  let cur = null;

  const close = () => {
    if (!cur) return;
    cur.lineEnd = cur.lastContent;
    cur.raw = lines.slice(cur.lineStart, cur.lineEnd + 1).join('\n');
    blocks.push(cur);
    cur = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.trim() === '') continue;
    const head = HEAD.exec(raw);
    if (head) {
      close();
      const word = head[1];
      const key = word.toLowerCase();
      if (seen.has(key)) errors.push({ type: 'duplicateWord', line: i + 1, word, raw });
      seen.set(key, true);
      cur = { word, key, level: null, date: null, note: null, levelLine: null, noteLine: null, lineStart: i, lastContent: i, raw: '' };
      continue;
    }
    if (!cur) {
      errors.push({ type: 'orphanLine', line: i + 1, raw });
      continue;
    }
    const lv = LEVEL_LINE.exec(raw);
    if (lv) {
      if (cur.levelLine !== null) {
        errors.push({ type: 'duplicateLevel', line: i + 1, word: cur.word, raw });
        continue;
      }
      cur.level = Number(lv[1]);
      cur.date = lv[2] || null;
      cur.levelLine = i;
      cur.lastContent = i;
      continue;
    }
    const nt = NOTE_LINE.exec(raw);
    if (nt) {
      if (cur.noteLine !== null) {
        errors.push({ type: 'duplicateNote', line: i + 1, word: cur.word, raw });
        continue;
      }
      cur.note = nt[1];
      cur.noteLine = i;
      cur.lastContent = i;
      continue;
    }
    errors.push({ type: 'unknownLine', line: i + 1, word: cur.word, raw });
    cur.lastContent = i;
  }
  close();
  errors.sort((a, b) => a.line - b.line);
  return { blocks, errors };
}

export function serialize(blocks) {
  return (blocks || []).map((b) => blockLines(b).join('\n')).join('\n\n') + ((blocks || []).length ? '\n' : '');
}

export function findBlock(parsed, word) {
  const key = String(word || '').toLowerCase();
  return parsed.blocks.find((b) => b.key === key) || null;
}

// 把新段落按排序键插进该在的位置：排在第一个比它大的段落前面，否则接在末尾。
export function planInsertBlock(text, parsed, block) {
  const lines = text.split(/\r?\n/);
  const key = sortKey(block.word);
  const after = parsed.blocks
    .filter((b) => sortKey(b.word) > key)
    .sort((a, b) => a.lineStart - b.lineStart)[0];
  if (after) {
    return { edits: [{ type: 'insertBefore', lineStart: after.lineStart, lineEnd: after.lineStart, newText: [...blockLines(block), ''].join('\n'), word: block.word }] };
  }
  const last = parsed.blocks[parsed.blocks.length - 1];
  if (!last) {
    const at = lines.length === 1 && lines[0] === '' ? 0 : lines.length;
    return { edits: [{ type: 'insertBefore', lineStart: at, lineEnd: at, newText: blockLines(block).join('\n'), word: block.word }] };
  }
  return { edits: [{ type: 'insertAfter', lineStart: last.lineEnd, lineEnd: last.lineEnd, newText: ['', ...blockLines(block)].join('\n'), word: block.word }] };
}

// 改档位：段落不在就新建。同一档同一天算 noop，不产生多余备份（D70：只在真的变了才写盘）。
export function planSetLevel(text, word, level, dateStr) {
  if (typeof word !== 'string' || !word.trim()) return err('badWord', '词头不能为空');
  if (!LEVELS.includes(level)) return err('badLevel', `档位只能是 ${LEVELS.join('/')}`);
  const date = dateStr === undefined || dateStr === null ? todayStr() : dateStr;
  if (!DATE.test(date)) return err('badDate', '日期必须写成 YYYY-MM-DD');
  const parsed = parse(text);
  if (parsed.errors.length) return err('writingBroken', '产出清单里有解析不了的行，先修好再写', { errors: parsed.errors.slice(0, 5) });
  const w = word.trim();
  const block = findBlock(parsed, w);
  if (!block) return planInsertBlock(text, parsed, { word: w, level, date, note: null });
  if (block.level === level && block.date === date) return { edits: [], noop: true, block };
  const line = `- 档 ${level} · 上次 ${date}`;
  if (block.levelLine === null) {
    return { edits: [{ type: 'insertAfter', lineStart: block.lineStart, lineEnd: block.lineStart, newText: line, word: w }], block: { ...block, level, date } };
  }
  return { edits: [{ type: 'replace', lineStart: block.levelLine, lineEnd: block.levelLine, newText: line, word: w }], block: { ...block, level, date } };
}

// 改批注：只有人手上的那行，`note` 给空串就是删掉它。工具不会走到这里覆盖别人的批注。
export function planSetNote(text, word, note) {
  if (typeof word !== 'string' || !word.trim()) return err('badWord', '词头不能为空');
  if (typeof note !== 'string') return err('badNote', '批注必须是字符串');
  const parsed = parse(text);
  if (parsed.errors.length) return err('writingBroken', '产出清单里有解析不了的行，先修好再写', { errors: parsed.errors.slice(0, 5) });
  const w = word.trim();
  const flat = note.replace(/\s*\r?\n\s*/g, ' ').trim();
  const block = findBlock(parsed, w);
  if (!block) {
    if (flat === '') return { edits: [], noop: true, block: null };
    return planInsertBlock(text, parsed, { word: w, level: null, date: null, note: flat });
  }
  if (block.noteLine === null) {
    if (flat === '') return { edits: [], noop: true, block };
    return { edits: [{ type: 'insertAfter', lineStart: block.lastContent, lineEnd: block.lastContent, newText: `- 批注：${flat}`, word: w }], block: { ...block, note: flat } };
  }
  if ((block.note || '') === flat) return { edits: [], noop: true, block };
  if (flat === '') {
    return { edits: [{ type: 'replace', lineStart: block.noteLine, lineEnd: block.noteLine, newText: '', word: w }], block: { ...block, note: null } };
  }
  return { edits: [{ type: 'replace', lineStart: block.noteLine, lineEnd: block.noteLine, newText: `- 批注：${flat}`, word: w }], block: { ...block, note: flat } };
}

// 整段替换与删除：同步的三方合并拿它们把某一边的版本搬到画布上（与词表的 plan* 同一套路）。
// 与 planSetLevel/planSetNote 一样先 guard：解析器都读不懂的清单不按行号动刀——合并那一步本来就
// 会拒，但 takeBack 是直接从备份里挖一段回来往上盖，那条路没有经过合并。
export function planReplaceBlock(text, word, block) {
  const parsed = parse(text);
  if (parsed.errors.length) return { error: { code: 'writingBroken', message: '产出清单读不懂，先修好再动它', details: parsed.errors.slice(0, 5) } };
  const found = findBlock(parsed, word);
  if (!found) return { edits: [], noop: true, missing: true };
  return { edits: [{ type: 'replace', lineStart: found.lineStart, lineEnd: found.lineEnd, newText: blockLines(block).join('\n'), word }] };
}

export function planDeleteBlock(text, word) {
  const parsed = parse(text);
  if (parsed.errors.length) return { error: { code: 'writingBroken', message: '产出清单读不懂，先修好再动它', details: parsed.errors.slice(0, 5) } };
  const found = findBlock(parsed, word);
  if (!found) return { edits: [], noop: true, missing: true };
  // 连段落后面那个空行一起吃掉，否则删几次就攒出一串空行。
  const lines = text.split(/\r?\n/);
  let end = found.lineEnd;
  if (lines[end + 1] === '' && lines[end + 2] !== undefined) end += 1;
  return { edits: [{ type: 'replace', lineStart: found.lineStart, lineEnd: end, newText: '', word }] };
}

export function applyWritingEdits(text, edits) {
  return applyEdits(text, edits);
}
