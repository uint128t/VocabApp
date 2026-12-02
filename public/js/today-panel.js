import { $, api, toast, report, fitChrome } from './core.js';

// 今日面板（D70）：一条流只做一件事。
// 工作日走再认——新词先摊开看一遍再打分，到期的先回想、点「看答案」才揭示，攒够间隔的批量勾掌握；
// 周末走产出——6 个词各写一句英文，AI 按书面搭配与词性判，判对落 2 档，3 档（用进过自己作文）只能手点。
// 全程一次一张卡，按下去就地换下一张：「没有反馈」和「功能坏了」在他眼里是同一件事。

const GRADES = [
  { g: 1, label: '重来', title: '10 分钟后再见，连击清零' },
  { g: 2, label: '困难', title: '间隔 ×1.2' },
  { g: 3, label: '一般', title: '间隔 ×2.2' },
  { g: 4, label: '轻松', title: '间隔 ×2.8' },
];

let book = null;
let queue = [];
let cursor = 0;
let revealed = false;
// 进度那一行的分母是「这一轮开始时有多少」，不是服务端现算的余额——否则每评一张分母就缩一次，
// 读到的是「0/3」这种越做越少的怪数字。
let totals = { newWords: 0, due: 0 };

const day = () => (book && book.day === 'weekend' ? 'weekend' : 'weekday');

function senseLines(senses, { hide = false } = {}) {
  const box = document.createElement('div');
  box.className = 'today-senses';
  for (const s of senses) {
    const row = document.createElement('div');
    row.className = 'today-sense';
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = `#${s.level}`;
    row.appendChild(tag);
    if (hide) {
      const held = document.createElement('span');
      held.className = 'today-held';
      held.textContent = '释义已藏';
      row.appendChild(held);
    } else {
      const def = document.createElement('span');
      def.className = 'today-def';
      def.textContent = s.definition;
      row.appendChild(def);
      const ex = document.createElement('span');
      ex.className = 'today-example';
      ex.textContent = s.example;
      row.appendChild(ex);
      if (s.chinese) {
        const cn = document.createElement('span');
        cn.className = 'today-chinese';
        cn.textContent = s.chinese;
        row.appendChild(cn);
      }
    }
    box.appendChild(row);
  }
  return box;
}

function head(word, chapter, extra) {
  const h = document.createElement('div');
  h.className = 'today-head';
  const w = document.createElement('strong');
  w.textContent = word;
  h.appendChild(w);
  if (extra) {
    const note = document.createElement('span');
    note.className = 'count';
    note.textContent = extra;
    h.appendChild(note);
  }
  if (chapter) {
    const c = document.createElement('span');
    c.className = 'count';
    c.textContent = chapter;
    h.appendChild(c);
  }
  return h;
}

function gradeRow(onPick, { disabled = false } = {}) {
  const row = document.createElement('div');
  row.className = 'today-grades';
  for (const item of GRADES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn grade grade-${item.g}`;
    btn.textContent = item.label;
    btn.title = item.title;
    btn.disabled = disabled;
    btn.addEventListener('click', () => onPick(item.g));
    row.appendChild(btn);
  }
  return row;
}

function renderProgress() {
  const left = queue.slice(cursor);
  const news = left.filter((c) => c.kind === 'new').length;
  const dues = left.filter((c) => c.kind === 'due').length;
  const bits = [];
  if (totals.newWords) bits.push(`新词 ${totals.newWords - news}/${totals.newWords}`);
  if (totals.due) bits.push(`到期 ${totals.due - dues}/${totals.due}`);
  $('#todayProgress').textContent = bits.join(' · ');
  if (book && !left.length) {
    const done = [];
    if (totals.newWords) done.push(`${totals.newWords} 个新词`);
    if (totals.due) done.push(`${totals.due} 条到期`);
    $('#todayDone').hidden = !done.length;
    $('#todayDone').textContent = done.length ? `${done.join('与')}都过了一轮。${book.promotions.length ? '下面那批可以勾掌握了。' : '今天没有可标记掌握的。'}` : '';
  } else {
    $('#todayDone').hidden = true;
  }
}

function renderPromote() {
  const box = $('#todayPromote');
  box.textContent = '';
  if (!book || !book.promotions.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const title = document.createElement('p');
  title.className = 'job-line';
  title.textContent = `可标记掌握 ${book.promotions.length} 条（间隔都够 30 天了）`;
  box.appendChild(title);
  const list = document.createElement('ul');
  list.className = 'today-chips';
  for (const p of book.promotions) {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = p.word;
    li.appendChild(b);
    li.append(document.createTextNode(` · 第 ${p.sense + 1} 条 · 间隔 ${Math.floor(p.intervalDays)} 天`));
    list.appendChild(li);
  }
  box.appendChild(list);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn primary';
  btn.textContent = '勾上这些义项';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '正在写盘…';
    try {
      const out = await api('/api/srs/promote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: book.promotions.map((p) => ({ word: p.word, sense: p.sense })) }),
      });
      report($('#todayFeedback'), `已勾 ${out.changed} 条 · 备份 ${out.backup || '无需写盘'}`);
      await load();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '勾上这些义项';
      report($('#todayFeedback'), e.message, true);
    }
  });
  box.appendChild(btn);
}

function renderCard() {
  const box = $('#todayCard');
  box.textContent = '';
  box.hidden = true;
  revealed = false;
  renderProgress();
  renderPromote();
  const card = queue[cursor];
  if (!card) return;
  box.hidden = false;
  box.classList.add('rise-in');
  if (card.kind === 'new') {
    box.appendChild(head(card.word, card.chapter, '生词 · 看一眼就行'));
    box.appendChild(senseLines(card.senses));
    const tip = document.createElement('p');
    tip.className = 'hint';
    tip.textContent = '这个评分记在这条词的每条未勾义项上；按「轻松」就是三天后再见。';
    box.appendChild(tip);
    box.appendChild(gradeRow((g) => rate(card, g)));
    return;
  }
  box.appendChild(head(card.word, card.chapter, card.missed ? '从没评上过 · 先补个分' : `间隔 ${Math.floor(card.intervalDays)} 天 · 上次${['', '重来', '困难', '一般', '轻松'][card.lastG] || '没评'}`));
  const hidden = senseLines([card], { hide: true });
  box.appendChild(hidden);
  const reveal = document.createElement('button');
  reveal.type = 'button';
  reveal.className = 'btn';
  reveal.textContent = '看答案';
  const grades = gradeRow((g) => rate(card, g), { disabled: true });
  reveal.addEventListener('click', () => {
    revealed = true;
    hidden.replaceWith(senseLines([card]));
    reveal.hidden = true;
    for (const btn of grades.children) btn.disabled = false;
    fitChrome();
  });
  box.appendChild(reveal);
  box.appendChild(grades);
}

async function rate(card, grade) {
  const targets = card.kind === 'new' ? card.senses.map((s) => s.sense) : [card.sense];
  const btns = $('#todayCard').querySelectorAll('.grade');
  for (const b of btns) b.disabled = true;
  try {
    for (const sense of targets) {
      // 一台设备上两张卡之间的失败不中断整轮：记下来继续走，末尾一次性报数。
      const out = await api('/api/srs/rate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ word: card.word, sense, grade }),
      });
      book = { ...book, day: out.day };
    }
    cursor += 1;
    renderCard();
    if (cursor >= queue.length) await load();
  } catch (e) {
    for (const b of btns) b.disabled = false;
    report($('#todayFeedback'), `${card.word} 没记上：${e.message}`, true);
  }
}

// —— 周末：产出段 ——

function checklistText(items) {
  const lines = ['今天写作必须用掉这几个词（写不出来就算没过关）：', ''];
  for (const it of items) {
    lines.push(`- ${it.word}：${it.definition}${it.example ? ` · 表里的例句「${it.example}」` : ''}`);
  }
  lines.push('', '改稿口径：词汇 B2+/C1−，词数与原文相同或最多少 5 词，句式要多样（非谓语、倒装、从句）。');
  return lines.join('\n');
}

async function copyText(value, where) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
      toast('清单已复制，贴进改稿的对话就行');
      return;
    }
    throw new Error('没有剪贴板接口');
  } catch {
    const pre = document.createElement('pre');
    pre.className = 'today-copy-fallback';
    pre.textContent = value;
    where.appendChild(pre);
    report($('#todayFeedback'), '这个界面复制不了，选中下面这段自己拷', true);
  }
}

function renderWriting() {
  const box = $('#todayWriting');
  box.textContent = '';
  if (day() !== 'weekend') {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const items = (book.writing && book.writing.items) || [];
  if (book.writing && book.writing.errors) {
    const warn = document.createElement('p');
    warn.className = 'hint bad';
    warn.textContent = `产出清单里有 ${book.writing.errors} 行读不懂，先修好才写得动（软件不去猜）。`;
    box.appendChild(warn);
  }
  if (!items.length) {
    const none = document.createElement('p');
    none.className = 'job-line';
    none.textContent = '今天没有可练的产出词：周末练的是「再认已勾、还没写进过句子」的那批。';
    box.appendChild(none);
    return;
  }

  const list = document.createElement('div');
  list.className = 'writing-rows';
  const rows = new Map();
  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'writing-row';
    row.appendChild(head(it.word, null, it.writing ? `档 ${it.writing}` : '没练过'));
    const cue = document.createElement('p');
    cue.className = 'writing-cue';
    cue.textContent = `${it.definition}${it.chinese ? ` · ${it.chinese}` : ''}`;
    row.appendChild(cue);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'writing-input';
    input.placeholder = `用 ${it.word} 写一句英文`;
    input.dataset.word = it.word;
    row.appendChild(input);
    const verdict = document.createElement('p');
    verdict.className = 'writing-verdict';
    verdict.hidden = true;
    row.appendChild(verdict);
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'btn ghost tiny';
    use.textContent = '这篇里我用过它';
    use.title = '只有你自己知道有没有用进作文——这一点就是第 3 档';
    use.addEventListener('click', async () => {
      use.disabled = true;
      try {
        await api('/api/writing/set', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ word: it.word, level: 3 }) });
        toast(`${it.word} 记到档 3，以后不再占额度`);
        await load();
      } catch (e) {
        use.disabled = false;
        report($('#todayFeedback'), e.message, true);
      }
    });
    row.appendChild(use);
    rows.set(it.word, { input, verdict, item: it, root: row });
    list.appendChild(row);
  }
  box.appendChild(list);

  const submit = document.createElement('button');
  submit.type = 'button';
  submit.className = 'btn primary';
  submit.textContent = `交这 ${items.length} 句给模型判`;
  submit.addEventListener('click', async () => {
    const payload = [];
    for (const [, r] of rows) {
      const sentence = r.input.value.trim();
      if (!sentence) continue;
      payload.push({ word: r.item.word, sense: r.item.sense, sentence });
    }
    if (!payload.length) {
      report($('#todayFeedback'), '一句都没写，模型没什么可判', true);
      return;
    }
    submit.disabled = true;
    submit.textContent = '正在判…';
    try {
      const out = await api('/api/writing/judge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: payload }),
      });
      let up = 0;
      for (const r of out.results) {
        if (!r) continue;
        const row = rows.get(r.word);
        if (!row) continue;
        row.verdict.hidden = false;
        row.verdict.className = `writing-verdict ${r.pass ? 'good' : 'bad'}`;
        row.verdict.textContent = r.unparsed
          ? '模型这次没答上，重来一遍这一句'
          : `${r.pass ? `档 ${r.level}` : '没成'} · ${r.reason}${r.suggestion ? ` · ${r.suggestion}` : ''}`;
        if (r.pass) {
          up += 1;
          // 就地改那枚档位徽标：整段重载会把刚写出来的反馈冲掉，判词正是要当场看的。
          const badge = row.root.querySelectorAll('.today-head .count')[0];
          if (badge) badge.textContent = `档 ${r.level}`;
        }
      }
      report($('#todayFeedback'), `判完 ${out.results.length} 句，${up} 句站得住${out.backup ? ` · 备份 ${out.backup}` : ''}`);
    } catch (e) {
      report($('#todayFeedback'), e.message, true);
    } finally {
      submit.disabled = false;
      submit.textContent = `交这 ${items.length} 句给模型判`;
    }
  });
  box.appendChild(submit);

  const block = document.createElement('div');
  block.className = 'writing-checklist';
  const title = document.createElement('p');
  title.className = 'job-line';
  title.textContent = '今天写作要带的词';
  block.appendChild(title);
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn';
  copy.textContent = '复制成改稿要求';
  copy.addEventListener('click', () => copyText(checklistText(items), block));
  block.appendChild(copy);
  box.appendChild(block);
  fitChrome();
}

async function load() {
  const cardBox = $('#todayCard');
  try {
    book = await api('/api/today');
  } catch (e) {
    book = null;
    cardBox.hidden = true;
    $('#todayWriting').hidden = true;
    $('#todayPromote').hidden = true;
    $('#todayDone').hidden = true;
    $('#todayDay').textContent = '';
    $('#todayProgress').textContent = '';
    report($('#todayFeedback'), e.message, true);
    return;
  }
  $('#todayDay').textContent = book.day === 'weekend' ? '周末 · 只练产出' : `工作日 · 池子 ${book.pool} 词`;
  $('#todayHint').textContent =
    book.day === 'weekend'
      ? '周末不抽新词：给每个词写一句英文，模型按书面搭配与词性判。判对进 2 档，用进过自己的作文由你点到 3 档。'
      : '工作日只管认不认识：新词看一眼打个分，到期的先回想再揭示。评分只写进复习日志，词表不动。';
  // 周末不排再认卡：接口照样算出到期与余额（数据层不藏），界面只是不催——欠的留到周一还。
  queue =
    book.day === 'weekend'
      ? []
      : [...book.newWords.map((w) => ({ kind: 'new', ...w })), ...book.due.map((d) => ({ kind: 'due', ...d }))];
  totals = { newWords: queue.filter((c) => c.kind === 'new').length, due: queue.filter((c) => c.kind === 'due').length };
  cursor = 0;
  renderCard();
  renderWriting();
  fitChrome();
}

$('#todayReload').addEventListener('click', () => load());

export { load as refreshToday };
