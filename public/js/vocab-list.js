// 词表面板：统计与侧栏概览、列表渲染、就地编辑、复选与批量操作、重构建议面板、
// 以及条目右下角的「考这个词」。

import { $, CEFR, state, api, toast, text, fillSelect, fillOptions, LABELS, fitChrome, activateTab, prefs } from './core.js';
import { senseRow, readSenses, answerRow } from './sense-ui.js';
import { initBatchPanels, locksState } from './batch-panels.js';

// 掌握状态三档的说法在 core 的 LABELS.mastery 一处；筛选下拉也按它填。
const MASTERY_TEXT = LABELS.mastery;
fillOptions($('#mastery'), MASTERY_TEXT, '掌握状态');

function visibleEntries() {
  const q = $('#q').value.trim().toLowerCase();
  const chapter = $('#chapter').value;
  const difficulty = $('#difficulty').value;
  const mastery = $('#mastery').value;
  // 只看短语：词头带空格的多词条目（break loose / take ... for granted），s'mores 这类单词不进。
  const phraseOnly = $('#phraseOnly').classList.contains('active');
  return state.entries.filter((e) => {
    if (phraseOnly && !/\S\s+\S/.test(e.word)) return false;
    if (chapter && e.chapter !== chapter) return false;
    if (difficulty && !(e.senses || []).some((s) => s.level === difficulty)) return false;
    if (mastery && e.mastery !== mastery) return false;
    if (q && !text(e.word, e.definition, e.chinese).toLowerCase().includes(q)) return false;
    return true;
  });
}

function statTile(label, value, total, kind = '') {
  const box = document.createElement('div');
  box.className = kind ? `stat ${kind}` : 'stat';
  const b = document.createElement('b');
  b.textContent = String(value);
  box.append(b);
  if (total !== null) {
    const i = document.createElement('i');
    i.textContent = `/ ${total}`;
    box.append(i);
  }
  const span = document.createElement('span');
  span.textContent = label;
  box.append(span);
  return box;
}

// 侧栏底部那两行共用这一套：一行字 + 一根条。条上按比例画色段，剩下的留白就是还没掌握的那截
// （所以「不掌握」不单独着色，跟义项那行的口径一样）。
function ovRow(text) {
  const row = document.createElement('div');
  row.className = 'ov-row';
  const span = document.createElement('span');
  span.textContent = text;
  row.append(span);
  return row;
}

function ovBar(segments, total) {
  const track = document.createElement('div');
  track.className = 'ov-bar';
  for (const [kind, n] of segments) {
    if (!n) continue;
    const seg = document.createElement('i');
    if (kind) seg.className = kind;
    seg.style.width = `${total ? (n / total) * 100 : 0}%`;
    track.append(seg);
  }
  return track;
}

function renderStats() {
  const s = state.stats;
  const n = s.senses || { total: 0, checked: 0, unchecked: 0 };
  $('#stats').replaceChildren(
    statTile('词', s.total, null),
    statTile('条义项', n.total, null),
    statTile('完全掌握', s.full, s.total, 'ok'),
    statTile('部分掌握', s.partial, s.total, 'partial'),
    statTile('不掌握', s.none, s.total),
    statTile('已掌握义项', n.checked, n.total, 'ok'),
    statTile('未掌握义项', n.unchecked, n.total),
  );
  const head = document.createElement('div');
  head.className = 'ov-head';
  head.textContent = `共 ${s.total} 词 · ${n.total} 条义项`;
  $('#overview').replaceChildren(
    head,
    ovRow(`完全 ${s.full} · 部分 ${s.partial} · 不掌握 ${s.none}`),
    ovBar([['full', s.full], ['partial', s.partial]], s.total),
    ovRow(`已掌握义项 ${n.checked} / ${n.total}`),
    ovBar([['', n.checked]], n.total),
  );
  // 概览的字数变了，顶栏那两条的占位跟着变（概览是同行的一份子）：重新量一遍。
  fitChrome();
}

function editForm(entry, li) {
  const form = document.createElement('div');
  form.className = 'edit-form';

  const list = document.createElement('div');
  list.className = 'sense-list';
  const senses = entry.senses.map((s, i) =>
    i === 0 && !s.definition && !s.chinese && entry.definition
      ? { ...s, definition: entry.definition, checked: s.checked }
      : s,
  );
  for (const sense of senses) list.append(senseRow(entry, sense, { withCheck: true }));

  // 表里只存了档位本身，查表过程没落盘；补一次只查表的请求，把逐步命中填进每行的依据方块。
  api('/api/level/plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ words: [entry.word] }),
  })
    .then((res) => {
      const trace = res.items[0]?.trace;
      if (!trace) return;
      for (const row of list.querySelectorAll('.sense-item')) row.api?.card?.api?.update({ trace });
    })
    .catch(() => {});

  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'btn ghost';
  add.textContent = '+ 添加义项';
  add.addEventListener('click', () =>
    list.append(senseRow(entry, { level: null, definition: '', example: '', checked: false }, { withCheck: true })),
  );

  const chk = document.createElement('input');
  chk.type = 'checkbox';
  chk.checked = senses.every((s) => s.checked);
  const mastery = document.createElement('label');
  mastery.className = 'row-inline';
  mastery.title = '勾上 = 这个词的每条义项都算掌握（完全掌握）；只勾一部分就是部分掌握';
  mastery.append(chk, document.createTextNode(' 全部义项已掌握'));
  chk.addEventListener('change', () => {
    for (const box of list.querySelectorAll('.sense-check')) box.checked = chk.checked;
  });

  const msg = document.createElement('span');
  msg.className = 'edit-msg';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn ghost';
  cancel.textContent = '取消';
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'btn primary';
  save.textContent = '保存';

  cancel.addEventListener('click', () => li.replaceWith(entryNode(entry)));
  save.addEventListener('click', async () => {
    const rows = readSenses(list);
    if (!rows.length) {
      msg.textContent = '至少保留一条义项';
      msg.className = 'edit-msg bad';
      return;
    }
    const blank = rows.findIndex((r) => !r.example);
    if (blank >= 0) {
      msg.textContent = `第 ${blank + 1} 条义项缺例句`;
      msg.className = 'edit-msg bad';
      return;
    }
    const empty = rows.findIndex((r) => !r.definition);
    if (empty >= 0) {
      msg.textContent = `第 ${empty + 1} 条义项缺释义`;
      msg.className = 'edit-msg bad';
      return;
    }
    const noLevel = rows.findIndex((r) => !r.level);
    if (noLevel >= 0) {
      msg.textContent = `第 ${noLevel + 1} 条义项还没定档，先选一个`;
      msg.className = 'edit-msg bad';
      return;
    }
    save.disabled = true;
    msg.textContent = '保存中…';
    msg.className = 'edit-msg';
    try {
      const res = await api('/api/commit-edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ word: entry.word, checked: rows.every((r) => r.checked), senses: rows }),
      });
      toast(res.noop ? `${entry.word} 没有变化，未写盘` : `${entry.word} 已更新${res.backup ? ` · 备份 ${res.backup}` : ''}`);
      await loadEntries();
    } catch (e) {
      save.disabled = false;
      msg.textContent = `失败：${e.message}`;
      msg.className = 'edit-msg bad';
    }
  });

  const actions = document.createElement('div');
  actions.className = 'sense-actions';
  actions.append(add, mastery, cancel, save, msg);
  form.append(list, actions);
  return form;
}

async function setSenseChecked(word, index, checked, box) {
  box.disabled = true;
  try {
    await api('/api/set-checked', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ word, sense: index, checked }),
    });
    // 勾选是最高频的动作：写盘成功就在本地落账——只改这个词的状态、重算统计、替换这一行。
    // 整表 GET + 全量重画（≈180ms）省掉，手机上省得更多。别的写操作照旧走 loadEntries。
    const entry = state.entries.find((e) => e.word === word);
    if (entry && entry.senses[index]) {
      entry.senses[index].checked = checked;
      const done = entry.senses.filter((s) => s.checked).length;
      entry.mastery = done === 0 ? 'none' : done === entry.senses.length ? 'full' : 'partial';
      recountStats();
      renderStats();
      // 掌握筛选开着时，勾选可能把这一行推出当前筛选（部分掌握 → 完全掌握）；
      // 那种情况退回整表重画，其余情况只换这一行。
      const filter = $('#mastery').value;
      if (filter && filter !== entry.mastery) {
        renderList();
      } else {
        const li = box.closest('li');
        if (li) li.replaceWith(entryNode(entry));
      }
    }
    toast(`${word}${index ? ` 第 ${index + 1} 条义项` : ''}${checked ? ' 已勾选' : ' 已取消勾选'}`);
  } catch (e) {
    box.checked = !checked;
    box.disabled = false;
    toast(e.message, 'bad');
  }
}

// 从内存里的 entries 重算三档词数与义项计数（一次 O(n) 扫描），勾选就地更新用。
function recountStats() {
  const s = { total: state.entries.length, full: 0, partial: 0, none: 0, senses: { total: 0, checked: 0, unchecked: 0 } };
  for (const e of state.entries) {
    if (e.mastery === 'full') s.full += 1;
    else if (e.mastery === 'partial') s.partial += 1;
    else s.none += 1;
    for (const sense of e.senses || []) {
      s.senses.total += 1;
      if (sense.checked) s.senses.checked += 1;
      else s.senses.unchecked += 1;
    }
  }
  state.stats = s;
}

// 词表行有两副面孔。正常模式只留义项行自带的勾选框（那是写盘开关）；
// 复选模式下义项行不出框、词头前面出一个多选框，行尾的编辑/删除一并收起。
let selectionMode = false;

function entryNode(e) {
  const li = document.createElement('li');
  // 完全掌握的词头压暗（早就认识的不用反复看）；三档的区分靠词头后面那枚标签。
  li.className = text('entry', e.mastery === 'full' && 'checked');

  const word = document.createElement('span');
  word.className = 'word';
  word.textContent = e.word;

  const head = document.createElement('div');
  head.className = 'head';
  if (selectionMode) {
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'pick';
    pick.checked = selected.has(e.word);
    pick.addEventListener('change', () => toggleSelected(e.word, pick.checked));
    head.append(pick);
  }
  head.append(word);

  // 词头这行标掌握状态、不标档位：档位是按义项来的，只写在义项行上。部分掌握顺带写
  // 「勾了几条 / 共几条」，一眼能看出还差多少。
  const masteryTag = document.createElement('span');
  masteryTag.className = 'tag';
  masteryTag.dataset.mastery = e.mastery;
  masteryTag.textContent =
    e.mastery === 'partial'
      ? `${MASTERY_TEXT.partial} ${e.senses.filter((s) => s.checked).length}/${e.senses.length}`
      : MASTERY_TEXT[e.mastery];
  head.append(masteryTag);

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'edit-btn';
  edit.textContent = '编辑';
  edit.addEventListener('click', () => li.replaceChildren(editForm(e, li)));

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'delete-btn';
  del.textContent = '删除';
  let armTimer;
  const disarm = () => {
    clearTimeout(armTimer);
    del.textContent = '删除';
    del.classList.remove('armed');
  };
  del.addEventListener('click', () => {
    if (!del.classList.contains('armed')) {
      del.classList.add('armed');
      del.textContent = `确认删除 ${e.word}`;
      armTimer = setTimeout(disarm, 5000);
      return;
    }
    disarm();
    del.disabled = true;
    api('/api/commit-delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ word: e.word }),
    })
      .then((res) => {
        state.entries = state.entries.filter((x) => x.word !== e.word);
        state.stats = res.stats;
        renderStats();
        renderList();
        toast(`已删除 ${res.word} · 备份 ${res.backup}`);
      })
      .catch((e2) => {
        del.disabled = false;
        toast(`删除失败：${e2.message}`, 'bad');
      });
  });

  if (!selectionMode) {
    const actions = document.createElement('div');
    actions.className = 'head-actions';
    actions.append(edit, del);
    head.append(actions);
  }

  li.append(head);

  const senses = e.senses;
  senses.forEach((sense, i) => {
    const row = document.createElement('div');
    row.className = text('child', !sense.example && 'empty');

    if (!selectionMode) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'sense-check';
      check.checked = Boolean(sense.checked);
      check.title = senses.length > 1 ? `第 ${i + 1} 条义项是否掌握` : '是否已掌握';
      check.addEventListener('change', () => setSenseChecked(e.word, i, check.checked, check));
      row.append(check);
    }

    if (sense.level) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.dataset.level = sense.level;
      tag.textContent = `#${sense.level}`;
      row.append(tag, document.createTextNode(' '));
    }
    if (sense.definition) {
      const def = document.createElement('span');
      def.className = 'sense-def';
      def.textContent = sense.definition;
      row.append(def, document.createTextNode(' — '));
    }
    if (sense.chinese) {
      const zh = document.createElement('span');
      zh.className = 'zh';
      zh.textContent = sense.chinese;
      row.append(zh, document.createTextNode(' '));
    }
    const ex = document.createElement('span');
    ex.className = 'sense-ex';
    ex.textContent = sense.example || '缺例句';
    row.append(ex);
    li.append(row);
  });

  if (!selectionMode) {
    const foot = document.createElement('div');
    foot.className = 'entry-foot';
    const check = document.createElement('button');
    check.type = 'button';
    check.className = 'edit-btn';
    check.textContent = '考这个词';
    check.addEventListener('click', () => li.replaceChildren(wordCheckCard(e, li)));
    foot.append(check);
    li.append(foot);
  }
  return li;
}

// 「考这个词」：就地展开答题卡，逐条填释义、逐条判定。
// 判定从不写盘；通过的义项旁给一颗「勾选为已掌握」，点它才写。
// 写盘后不立刻重画整表（否则卡片会被冲掉），先记在 possibleDirty 上，
// 等关掉卡片再刷新列表与统计。
function wordCheckCard(e, li) {
  const card = document.createElement('div');
  card.className = 'check-card';
  let dirty = false;

  const close = () => {
    // entryNode 交回的就是一个新的 li，要拿它换掉手上这个；用 replaceChildren 会套成
    // li 里再套一个 li，内层又加一份 padding，缩回后整条行高就鼓了。
    li.replaceWith(entryNode(e));
    if (dirty) return loadEntries();
    return undefined;
  };

  const head = document.createElement('div');
  head.className = 'quiz-head';
  const title = document.createElement('strong');
  title.textContent = e.word;
  const meta = document.createElement('span');
  meta.className = 'card-status';
  meta.textContent = [`${(e.senses || []).length} 条义项`, MASTERY_TEXT[e.mastery]].join(' · ');
  head.append(title, meta);

  const hint = document.createElement('p');
  hint.className = 'quiz-hint';
  hint.textContent = '就地问答：填哪条判哪条，留空的不判；例句可选，填了会一起判。判定不写盘，通过的义项旁边会出现「勾选为已掌握」。';

  const list = document.createElement('div');
  list.className = 'answer-list';
  const rows = (e.senses || []).map((sense, i) => {
    const row = answerRow({ label: `义项 ${i + 1}`, level: sense.level, example: sense.example });
    row.api.sense = i;
    row.api.data = sense;
    row.api.checked = Boolean(sense.checked);
    if (sense.checked) {
      const flag = document.createElement('span');
      flag.className = 'answer-flag';
      flag.textContent = '已掌握';
      row.api.head.append(flag);
    }
    list.append(row.api.row);
    return row;
  });

  const status = document.createElement('span');
  status.className = 'count';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn ghost';
  cancel.textContent = '收起';
  cancel.addEventListener('click', close);
  const submit = document.createElement('button');
  submit.type = 'button';
  submit.className = 'btn primary';
  submit.textContent = '提交判定';

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  actions.append(cancel, submit);
  card.append(head, hint, list, actions, status);

  submit.addEventListener('click', async () => {
    const filled = rows.filter((row) => row.api.input.value.trim());
    if (!filled.length) {
      status.textContent = '至少填一条义项的释义';
      return;
    }
    submit.disabled = true;
    let passes = 0;
    for (let i = 0; i < filled.length; i += 1) {
      const row = filled[i];
      status.textContent = `判定中 ${i + 1}/${filled.length}…`;
      try {
        const res = await api('/api/judge', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            word: e.word,
            sense: row.api.sense,
            userDefinition: row.api.input.value.trim(),
            userExample: row.api.exampleInput.value.trim(),
            lang: prefs.lang,
          }),
        });
        if (res.pass) passes += 1;
        renderCheckVerdict(row, res, e, () => {
          dirty = true;
        });
      } catch (err) {
        renderCheckError(row, err);
      }
    }
    submit.disabled = false;
    status.textContent = `判了 ${filled.length} 条 · ${passes} 条通过`;
  });

  return card;
}

function renderCheckVerdict(row, res, entry, wrote) {
  const box = row.api.result;
  box.innerHTML = '';
  box.hidden = false;
  box.className = `answer-result ${res.pass ? 'pass' : 'fail'}`;

  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = res.pass ? 'PASS' : 'FAIL';
  const reason = document.createElement('p');
  reason.textContent = res.reason || (res.pass ? '判定通过。' : '判定未通过。');
  box.append(badge, reason);

  if (res.suggestion) {
    const sug = document.createElement('p');
    sug.className = 'suggestion';
    sug.textContent = `建议：${res.suggestion}`;
    box.append(sug);
  }

  const sense = row.api.data;
  const stored = document.createElement('p');
  stored.className = 'stored';
  stored.textContent = `表内：${sense.definition || '（缺释义）'}${sense.chinese ? ` · ${sense.chinese}` : ''}${
    sense.example ? ` · ${sense.example}` : ''
  }`;
  box.append(stored);

  if (!res.pass) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn';
  const label = () => {
    btn.textContent = row.api.checked ? '这条义项已勾选 · 撤销' : '勾选为已掌握';
  };
  label();
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const next = !row.api.checked;
    try {
      await api('/api/set-checked', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ word: entry.word, sense: row.api.sense, checked: next }),
      });
      row.api.checked = next;
      label();
      btn.disabled = false;
      wrote();
      toast(`${entry.word}${row.api.sense ? ` 第 ${row.api.sense + 1} 条义项` : ''}${next ? ' 已勾选' : ' 已取消勾选'}`);
    } catch (e) {
      btn.disabled = false;
      toast(e.message, 'bad');
    }
  });
  box.append(btn);
}

function renderCheckError(row, e) {
  const box = row.api.result;
  box.innerHTML = '';
  box.hidden = false;
  box.className = 'answer-result bad';
  box.textContent = `判定失败：${e.message}`;
}

function renderList() {
  const list = $('#list');
  list.innerHTML = '';
  const shown = visibleEntries();
  const frag = document.createDocumentFragment();
  if (!shown.length) {
    // 筛选落空时给一句话，别剩一个白框让人猜是坏了还是真没有。
    const empty = document.createElement('li');
    empty.className = 'list-empty';
    empty.textContent = state.entries.length
      ? '没有符合条件的词：换一个筛选，或清空搜索。'
      : '词表还是空的：去「加词」生成第一张草稿卡。';
    frag.append(empty);
  }
  for (const [i, e] of shown.entries()) {
    const li = entryNode(e);
    // 头几行排队浮进来（CSS 里 min(--i, 12) 封顶），后面的同时到位——只给排得上队的行写变量。
    if (i < 12) li.style.setProperty('--i', i);
    frag.append(li);
  }
  list.append(frag);
  $('#count').textContent = `显示 ${shown.length} / ${state.entries.length}`;
  syncSelection();
}

async function loadEntries() {
  const btn = $('#reload');
  btn.disabled = true;
  try {
    const body = await api('/api/entries');
    state.entries = body.entries;
    state.stats = body.stats;
    for (const word of [...selected]) {
      if (!state.entries.some((e) => e.word === word)) selected.delete(word);
    }
    const chapterList = [...new Set(body.entries.map((e) => e.chapter).filter(Boolean))];
    fillSelect($('#chapter'), chapterList, $('#chapter').value);
    fillSelect($('#difficulty'), CEFR, $('#difficulty').value);
    renderStats();
    renderList();
  } catch (e) {
    toast(e.message, 'bad');
    $('#stats').textContent = `读取失败：${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

const selected = new Set();

function syncSelection() {
  const shown = visibleEntries();
  const inView = shown.filter((e) => selected.has(e.word)).length;
  $('#selectedCount').textContent = selected.size
    ? `已选 ${selected.size} 个词${inView !== selected.size ? `（当前筛选里 ${inView} 个）` : ''}`
    : '未选中任何词';
  const none = selected.size === 0;
  // 批量跑着的时候一律锁住。这几个按钮的 disabled 本来有两个人写（这里按选中数量、跑起来时
  // 按进度），中途被这里重新点亮就能起第二批，把前一批的「终止」顶掉。锁上时挂一句 title：
  // 光变灰没人知道为什么点不动。
  // panelLock 是第二把锁：清单面板露面之后就一直摆着（除非刷新页面），那期间也不许起新的一轮——
  // 两块面板都是单例，再跑一轮会把上一轮摆出来的结果直接抹掉。
  // 批量锁（batchBusy / panelLock）归 batch-panels 所有，这里只读它的状态。
  const locks = locksState();
  for (const id of ['#markChecked', '#markUnchecked', '#refactorBtn', '#levelBtn']) {
    const el = $(id);
    el.disabled = none || locks.busy || locks.panelLock;
    el.title = locks.busy
      ? '这一轮还在跑：等它跑完，或点旁边的「终止」'
      : locks.panelLock
        ? '上面还摆着一份清单：写完它、或刷新页面，才能再起一轮'
        : '';
  }
  $('#selectAll').checked = shown.length > 0 && shown.every((e) => selected.has(e.word));
}

function toggleSelected(word, on) {
  if (on) selected.add(word);
  else selected.delete(word);
  syncSelection();
}

function setSelectionMode(on) {
  selectionMode = on;
  if (!on) selected.clear();
  const btn = $('#selectMode');
  btn.textContent = on ? '退出复选' : '复选模式';
  btn.classList.toggle('active', on);
  for (const el of document.querySelectorAll('.selection-only')) el.hidden = !on;
  renderList();
}

// 批量面板（重构/复判/批量标记）在 batch-panels.js：选中集合与两个回调在这里交给它。
initBatchPanels({ selected, syncSelection, loadEntries });

$('#selectAll').addEventListener('change', (ev) => {
  const on = ev.target.checked;
  for (const entry of visibleEntries()) {
    if (on) selected.add(entry.word);
    else selected.delete(entry.word);
  }
  renderList();
});
$('#clearSelection').addEventListener('click', () => {
  selected.clear();
  renderList();
});
$('#selectMode').addEventListener('click', () => setSelectionMode(!selectionMode));
$('#phraseOnly').addEventListener('click', () => {
  const btn = $('#phraseOnly');
  btn.classList.toggle('active', !btn.classList.contains('active'));
  renderList();
});
for (const id of ['#chapter', '#difficulty', '#mastery']) {
  $(id).addEventListener('input', renderList);
}
// 搜索是逐键触发：每键全量重画 640 行太贵（手机上更痛），合并到停止输入 120ms 才筛。
let qDebounce = null;
$('#q').addEventListener('input', () => {
  clearTimeout(qDebounce);
  qDebounce = setTimeout(renderList, 120);
});

$('#reload').addEventListener('click', loadEntries);

// 加词卡片上的「定位到词表」走这里：筛选框与列表是本面板的 DOM，别的面板不直接动它们。
// 所有筛选一并清掉（含「只看短语」——定位单词时它开着会把目标行滤没，定位落空）。
function locateWord(word) {
  activateTab('vocab');
  $('#chapter').value = '';
  $('#difficulty').value = '';
  $('#mastery').value = '';
  $('#q').value = word;
  const phraseBtn = $('#phraseOnly');
  if (phraseBtn.classList.contains('active')) phraseBtn.click();
  renderList();
  document.querySelector('#list li')?.scrollIntoView({ block: 'center' });
}

export { loadEntries, locateWord };
