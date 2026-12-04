import { CEFR_LEVELS } from './cefr.js';
import { dueCards, newPicks, parseLog, replay } from './srs.js';
import { sortKey } from './vocab.js';
import { dayKind, parse as parseWriting, todayStr } from './writing.js';

// 今日那本账（D70）：词表 + 复习日志 + 产出清单三份现算，一次模型都不调。
// 界面与每日提醒读同一份，所以数字天生对得上——这里只吃文本，不碰文件也不碰网络。

export const NEW_WORDS_PER_DAY = 7;
export const WORDS_PER_WEEKEND = 6;
// 回填词表的判据（D71）：今天最后一次评分到「一般」就算认识（勾上），更低就取消。
export const CHECK_GRADE = 3;

// 对外一律用「义项在这条词条里的第几条」做键（与 `word#sense`、planSetSensesChecked 同口径）；
// 解析结果里那个 `index` 是文件行号，只属于写盘定位，不能端给界面或日志。
export function senseViews(entry) {
  return entry.senses.map((s, i) => ({
    sense: i,
    level: s.level,
    definition: s.definition,
    chinese: s.chinese,
    example: s.example,
    checked: s.checked,
  }));
}

// 一个词练哪条义项：已勾里挑档位最高的那条（最难的先上），同档取靠前那条。
export function hardestChecked(entry) {
  let best = -1;
  entry.senses.forEach((s, i) => {
    if (!s.checked) return;
    if (best < 0 || CEFR_LEVELS.indexOf(s.level) > CEFR_LEVELS.indexOf(entry.senses[best].level)) best = i;
  });
  return best < 0 ? null : senseViews(entry)[best];
}

// 回填词表（D71）：日志里**今天评过**的义项，按最后一次评分对账——≥一般 该勾上，更低该取消。
// 只算今天，是为了不去动早年手工勾的那些；判据全在日志里，所以服务重启、换台设备都算得出同一份。
export function pendingChecks({ entries, states, now = Date.now() }) {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const from = dayStart.getTime();
  const byWord = new Map(entries.map((e) => [e.word.toLowerCase(), e]));
  const out = [];
  for (const st of states.values()) {
    if (st.lastTs < from) continue;
    const e = byWord.get(String(st.w).toLowerCase());
    const sense = e && e.senses[st.s];
    if (!sense) continue;
    const checked = st.lastG >= CHECK_GRADE;
    if (checked === Boolean(sense.checked)) continue;
    out.push({
      word: e.word,
      sense: st.s,
      level: sense.level,
      definition: sense.definition,
      from: Boolean(sense.checked),
      to: checked,
      lastG: st.lastG,
    });
  }
  out.sort((a, b) => sortKey(a.word).localeCompare(sortKey(b.word)) || a.sense - b.sense);
  return out;
}

export function computeToday({ entries, logText = '', writingText = '', now = Date.now(), newPerDay = NEW_WORDS_PER_DAY, perWeekend = WORDS_PER_WEEKEND } = {}) {
  const states = replay(parseLog(logText).entries);
  const rated = new Set(states.keys());
  const key = (w, s) => `${String(w).toLowerCase()}#${s}`;
  const byWord = (word) => entries.find((e) => e.word.toLowerCase() === String(word).toLowerCase()) || null;
  const day = dayKind(now);
  const date = todayStr(now);
  const writing = parseWriting(writingText);
  const gradeOf = (word) => writing.blocks.find((b) => b.key === String(word).toLowerCase())?.level ?? null;

  // 新词池 = 还有义项没勾上、而且一条都没评过的词。评过的词已经在这台设备的复习账上了，
  // 它没评上的那些义项走「漏网」进到期段，不该再被当生词推一遍（否则天天见到同一批）。
  const seenWord = (e) => senseViews(e).some((v) => rated.has(key(e.word, v.sense)));
  const uncheckedWords = entries.filter((e) => e.senses.some((s) => !s.checked) && !seenWord(e));

  const newWords =
    day === 'weekday'
      ? newPicks(uncheckedWords.map((e) => e.word), date, newPerDay).map((w) => {
          const e = byWord(w);
          return { word: e.word, chapter: e.chapter, senses: senseViews(e).filter((v) => !v.checked) };
        })
      : [];

  const due = [];
  for (const st of dueCards(states, now)) {
    const e = byWord(st.w);
    const view = e ? senseViews(e)[st.s] : null;
    // 已勾的照样按日志到期回来（D71）：勾是「今天评出来的结论」，不是出队许可证——
    // 回来再评一次，评砸了就自己取消，间隔正常往前走。
    if (!view) continue;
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

  const backfill = pendingChecks({ entries, states, now });

  const items = [];
  if (day === 'weekend') {
    const cands = entries.filter((e) => gradeOf(e.word) !== 3 && hardestChecked(e)).map((e) => e.word);
    for (const w of newPicks(cands, date, perWeekend)) {
      const e = byWord(w);
      items.push({ ...hardestChecked(e), word: e.word, chapter: e.chapter, writing: gradeOf(e.word) });
    }
  }

  return {
    day,
    date,
    counts: { newWords: newWords.length, due: due.length, backfill: backfill.length, writing: items.length },
    pool: uncheckedWords.length,
    newWords,
    due,
    backfill,
    writing: {
      items,
      blocks: writing.blocks.map((b) => ({ word: b.word, level: b.level, date: b.date, note: b.note })),
      errors: writing.errors.length,
    },
  };
}
