import { CEFR_LEVELS } from './cefr.js';
import { dueCards, newPicks, parseLog, promotions, replay } from './srs.js';
import { dayKind, parse as parseWriting, todayStr } from './writing.js';

// 今日那本账（D70）：词表 + 复习日志 + 产出清单三份现算，一次模型都不调。
// 界面与每日提醒读同一份，所以数字天生对得上——这里只吃文本，不碰文件也不碰网络。

export const NEW_WORDS_PER_DAY = 7;
export const WORDS_PER_WEEKEND = 6;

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

export function computeToday({ entries, logText = '', writingText = '', now = Date.now(), newPerDay = NEW_WORDS_PER_DAY, perWeekend = WORDS_PER_WEEKEND } = {}) {
  const states = replay(parseLog(logText).entries);
  const rated = new Set(states.keys());
  const key = (w, s) => `${String(w).toLowerCase()}#${s}`;
  const byWord = (word) => entries.find((e) => e.word.toLowerCase() === String(word).toLowerCase()) || null;
  const isChecked = (w, s) => Boolean(byWord(w)?.senses[s]?.checked);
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
    const e = byWord(st.w);
    const view = e ? senseViews(e)[st.s] : null;
    if (!view || view.checked) continue;
    promote.push({ ...view, word: e.word, chapter: e.chapter, intervalDays: st.intervalDays });
  }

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
