// AI 批量面板：重构、档位复判、批量标记掌握。从 vocab-list.js 拆出来的这一块只管
// 「选中若干词之后跑模型、摆清单、写回」，列表渲染与筛选仍在 vocab-list。
// 与 vocab-list 的耦合只有三样，全部由 initBatchPanels 注入：selected（复选集合）、
// syncSelection（工具栏按钮的锁与计数）、loadEntries（写回后刷新列表）。
// 批量锁（batchBusy / panelLock）归本模块所有，vocab-list 通过 locksState() 读。

import { $, state, api, toast, report, inChunks, usageMeter, estimate, bigBatchGate } from './core.js';
import { levelSourceLine, voteAll } from './sense-ui.js';
import { levelCard } from './level-card.js';

// 正在跑的那一轮重构。点「终止」就是 abort 它：连接一关，服务端那边还没出结果的上游调用
// 也跟着停（server.js 里按连接断开中止），界面立刻解冻。
let refactorStop = null;
// 有没有一条批量在跑（重构或复判投票）。批量按钮的可用状态按它算。
let batchBusy = false;
// 重构 / 复判的清单面板都是单例，而且露面之后就一直摆在那儿（除非刷新页面）：摆着的时候
// 不许再起任何别的批量操作——再跑一轮会把上一轮摆出来的结果直接抹掉。
let panelLock = false;

// vocab-list 的 syncSelection 按这套锁算按钮的可用状态；只读，赋值走本模块内部的路径。
export const locksState = () => ({ busy: batchBusy, panelLock });

let deps = null;

// 清单长了就压成默认高度、右下角给个拖柄（CSS 里的 .preview.scrollable），高度随你拖；
// 矮清单不挂这个类：没东西可拖，白长一个角。
function fitPreview(list) {
  // 先按 .preview 的 340px 上限量一眼，量完再加类：加完类上限就变成 85vh 了。
  const capped = list.clientHeight;
  if (list.scrollHeight <= capped + 1) return;
  list.classList.add('scrollable');
  list.style.height = `${capped}px`;
}

// 重构出的义项也要定档（D30）：模型只写释义与例句，档位逐条跑三次投票，带上参考档位。
// 义项内并发（√n）；定不出档位的那条留「待定」，并把这个词标成写不进。
// onSense(i, sense) 每定完一条就叫一次，调用方据此把那一条就地画出来（别攒到最后）。
async function withLevels(item, { onSense, onStep } = {}, signal) {
  const model = $('#model').value;
  // 释义跟表里一模一样的义项不重投票：档位是对着这条释义定的，释义没变、档位就不该变。
  // 实测（5 个词 13 条义项）85% 原样回来——这一条把重构那半边的定档开销砍掉八成多。
  const kept = item.senses.map((sense, i) => {
    const before = (item.current && item.current.senses && item.current.senses[i]) || null;
    return Boolean(before && before.level && before.definition && before.definition.trim() === (sense.definition || '').trim());
  });
  item.senses.forEach((sense, i) => {
    if (!kept[i]) return;
    sense.level = item.current.senses[i].level;
    sense.vote = null;
    sense.kept = true;
    if (onSense) onSense(i, sense);
  });
  // 剩下那些摆在一批里问（多数词 1–3 条，一趟就问完）。
  await voteAll(
    item.senses
      .map((sense, i) => ({
        i,
        sense,
        target: { word: item.word, definition: sense.definition, example: sense.example },
      }))
      .filter(({ i }) => !kept[i]),
    {
      model,
      signal,
      onRow: ({ i, sense }, out, error) => {
        if (out && out.level) {
          sense.level = out.level;
          sense.vote = out;
          sense.trace = out.trace;
        } else {
          sense.level = null;
          sense.vote = null;
          // 没定出档位：把原因留下（中止时别把浏览器那句原样端给用户）。
          sense.voteError = error
            ? signal?.aborted
              ? '已终止，还没定档'
              : error.message
            : '这条没给出合法档位';
        }
        if (onSense) onSense(i, sense);
      },
      onProgress: (done, total) => onStep && onStep(done, total),
    },
  );
  const missing = item.senses.findIndex((s) => !s.level);
  if (missing >= 0) {
    return {
      ...item,
      writeable: false,
      error: { code: 'noLevel', message: `第 ${missing + 1} 条义项没定出档位：${item.senses[missing].voteError || '没定出档位'}` },
    };
  }
  // 定完档就按新档位重探一次写盘：服务端那份探测是拿占位档位做的，这里才是最终结论。
  return { ...item, writeable: true, error: null };
}

// 重构面板分两段：点下去先把选中的词全部摆出来（现有义项本地就有，这一段不调模型），跑的
// 时候哪个词回来就填哪一行、哪条义项定完档就填哪一条——和「重定档位」那边一样，从头到尾
// 界面上都有东西，而不是攒到整个词跑完才一起出现。
function refactorSlot(entry) {
  const li = document.createElement('li');
  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.className = 'refactor-pick';
  pick.disabled = true; // 跑完、而且定档完整，才允许勾

  const word = document.createElement('strong');
  word.textContent = entry.word;
  const move = document.createElement('span');
  move.className = 'move';
  const before = (entry.senses || []).map((s) => s.level || '—').join(' / ') || '—';
  move.textContent = `${before} → …`;
  const out = document.createElement('span');
  out.className = 'save-state';
  out.textContent = '排队中';
  li.append(pick, word, move, out);

  const senses = document.createElement('div');
  senses.className = 'refactor-senses';
  const hint = document.createElement('div');
  hint.className = 'hint';
  hint.hidden = true;
  const bad = document.createElement('div');
  bad.className = 'edit-msg bad';
  bad.hidden = true;
  li.append(senses, hint, bad);

  const slot = {
    li,
    pick,
    entry,
    item: null,
    lines: [],
    fallbackTrace: null,
    status(text, isBad = false) {
      out.textContent = text;
      out.className = isBad ? 'save-state bad' : 'save-state';
    },
    // 义项一到就先摆出来（档位还空着），定完一条就地更新那一条——不攒到整个词跑完。
    // pointers 是服务端算好的「释义等于表里另一个词头」（D65），比 B1 难的在行下标一句。
    showSenses(list, fallbackTrace, pointers) {
      slot.fallbackTrace = fallbackTrace || null;
      senses.replaceChildren();
      slot.lines = list.map((sense) => {
        const line = document.createElement('div');
        line.className = 'child';
        const tag = document.createElement('span');
        tag.className = 'tag';
        const text = document.createTextNode('');
        line.append(tag, text);
        // 定档依据跟着每条义项走，展开能看到逐步命中与几次投票。
        const card = levelCard({ level: null, trace: sense.trace || slot.fallbackTrace });
        senses.append(line, card);
        const node = { line, tag, text, card };
        slot.paint(node, sense);
        return node;
      });
      for (const p of pointers || []) {
        if (!p.tooHard) continue;
        const warn = document.createElement('div');
        warn.className = 'hint bad';
        warn.textContent = `释义「${p.definition}」正是表里的词头（${p.level}），换个朴素的短语更好懂`;
        const node = slot.lines[p.index];
        if (node) node.card.after(warn);
        else senses.append(warn);
      }
    },
    paint(node, sense) {
      if (sense.level) node.tag.dataset.level = sense.level;
      else delete node.tag.dataset.level;
      node.tag.textContent = sense.level ? `#${sense.level}` : '#—';
      node.text.textContent = ` ${sense.definition}${sense.chinese ? ` · ${sense.chinese}` : ''} — ${sense.example}`;
      node.card.api.update({
        level: sense.level,
        vote: sense.vote,
        trace: sense.trace || slot.fallbackTrace,
        error: sense.voteError,
        note: sense.kept ? '释义没变，沿用原档位' : null,
      });
    },
    updateSense(i, sense) {
      const node = slot.lines[i];
      if (node) slot.paint(node, sense);
    },
    done(item) {
      slot.item = item;
      move.textContent = `${before} → ${item.senses.map((s) => s.level).join(' / ')}`;
      out.textContent = '';
      // 已经流出来的那些就地更新，不整块重画（不然用户展开的依据方块会被收回去）。
      item.senses.forEach((sense, i) => slot.updateSense(i, sense));
      if (item.note) {
        hint.textContent = item.note;
        hint.hidden = false;
      }
      if (!item.writeable) {
        bad.textContent = `无法写盘：${item.error?.message || item.error?.code || '未知原因'}`;
        bad.hidden = false;
      }
      pick.disabled = !item.writeable;
      pick.checked = Boolean(item.writeable);
    },
  };
  return slot;
}

function openRefactorPanel(entries) {
  const panel = $('#refactorPanel');
  panel.innerHTML = '';
  panel.hidden = false;
  panelLock = true;
  deps.syncSelection();

  const head = document.createElement('p');
  head.className = 'quiz-hint';
  panel.append(head);

  const actions = document.createElement('div');
  actions.className = 'row';
  const all = document.createElement('button');
  all.type = 'button';
  all.className = 'btn ghost';
  all.textContent = '全选';
  const none = document.createElement('button');
  none.type = 'button';
  none.className = 'btn ghost';
  none.textContent = '全不选';
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'btn primary';
  apply.textContent = '确认写入';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn ghost';
  cancel.textContent = '取消';
  const result = document.createElement('span');
  result.className = 'save-state';
  actions.append(all, none, apply, cancel, result);
  panel.append(actions);

  // 「取消」是整块收摊：还在飞的调用一并中止，面板收掉、什么也不写回词表，工具栏那把锁跟着解开。
  const closePanel = () => {
    refactorStop?.abort();
    panel.hidden = true;
    panel.innerHTML = '';
    panelLock = false;
    deps.syncSelection();
  };
  cancel.addEventListener('click', () => {
    closePanel();
    toast('已取消这一轮重构，未写盘');
  });

  const list = document.createElement('ul');
  list.className = 'preview';
  const slots = entries.map((entry) => refactorSlot(entry));
  for (const slot of slots) list.append(slot.li);
  panel.append(list);
  fitPreview(list);

  // 开跑前就把这轮的账摆出来：一个词一次生成 + 每条义项三票。
  const expected = estimate({
    entries: entries.length,
    senses: entries.reduce((n, e) => n + (e.senses || []).length, 0),
  });
  const say = (extra) => {
    const ready = slots.filter((s) => s.item).length;
    head.textContent = `重构建议 ${ready}/${slots.length} 个词 · 预计 ${expected} · 勾选后一次写盘，写盘前自动备份${
      extra ? ` · ${extra}` : ''
    }`;
  };
  say('');

  all.addEventListener('click', () => {
    for (const slot of slots) if (!slot.pick.disabled) slot.pick.checked = true;
  });
  none.addEventListener('click', () => {
    for (const slot of slots) slot.pick.checked = false;
  });

  apply.addEventListener('click', async () => {
    const chosen = slots.filter((s) => s.pick.checked && s.item);
    if (!chosen.length) {
      report(result, '没有勾选任何词', true);
      return;
    }
    const payload = chosen.map((s) => ({ word: s.item.word, senses: s.item.senses, checked: s.item.checked }));
    apply.disabled = true;
    result.textContent = '写入中…';
    result.className = 'save-state';
    try {
      const out = await api('/api/refactor/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: payload }),
      });
      report(result, `已重构 ${out.changed} 条${out.failed.length ? ` · 跳过 ${out.failed.length}` : ''}${out.backup ? ` · 备份 ${out.backup}` : ''}`);
      deps.selected.clear();
      await deps.loadEntries();
      // 写过的那些从清单里摘掉，剩下的继续摆着。
      for (const slot of chosen) slot.li.remove();
      slots.splice(0, slots.length, ...slots.filter((s) => !chosen.includes(s)));
      if (!slots.length) {
        // 全都写完了就整块收摊：工具栏那把锁跟着解开，好接着跑下一批。
        closePanel();
        return;
      }
      say('');
    } catch (e) {
      report(result, `写入失败：${e.message}`, true);
    }
    apply.disabled = false;
  });

  return { slots, say };
}

// 档位复判（任务三）：档位依据没写进 markdown，只有生成那一刻知道，所以能复判的近似判据是
// 「这个词在参考词表里有没有东西可依」——一点参考都没有的那些义项，当初的档位就是纯 AI 自判。
// 两步点击：出清单（不调模型）→ 对勾选的义项并发跑三次取平均，最后点「确认写入」一次写盘。
// 面板一露面就一直摆着，那期间工具栏别的批量按钮都锁着（D41）。
// 行的样子与「重构」那面板一致（同一套 li/preview 版式），但**不展示例句**：这一版只关心档位。
function levelRow(item, sense, index) {
  const li = document.createElement('li');
  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.className = 'refactor-pick';
  pick.disabled = !sense.definition;
  // 档位现在一律由三票定（D30），所以默认全勾：复判是给旧数据按新口径重算一遍。
  pick.checked = !pick.disabled;

  const word = document.createElement('strong');
  word.textContent = `${item.word} · 义项 ${index + 1}`;
  const move = document.createElement('span');
  move.className = 'move';
  move.textContent = sense.level ? `#${sense.level}` : '#—';
  const out = document.createElement('span');
  out.className = 'save-state';
  li.append(pick, word, move, out);

  const senses = document.createElement('div');
  senses.className = 'refactor-senses';
  const line = document.createElement('div');
  line.className = 'child';
  line.textContent = `${sense.definition || '（缺释义）'}${sense.chinese ? ` · ${sense.chinese}` : ''}`;
  const card = levelCard({ level: sense.level, trace: item.trace });
  senses.append(line, card);
  li.append(senses);

  li.api = { item, sense, index, pick, out, card, move, level: sense.level };
  return li;
}

function renderLevelPanel(res) {
  const panel = $('#levelPanel');
  panel.innerHTML = '';
  panel.hidden = false;
  const rows = [];
  const total = res.items.reduce((n, item) => n + item.senses.length, 0);
  if (!total) {
    // 没东西可判：这条只留一句话，不该锁住工具栏（锁了就只能刷新页面才能再点别的）。
    panel.textContent = res.missing.length ? `没有可复判的词（${res.missing.length} 个查不到）` : '没有可复判的义项';
    return;
  }
  panelLock = true;
  deps.syncSelection();

  const head = document.createElement('p');
  head.className = 'quiz-hint';
  const plan = estimate({ senses: total });
  head.textContent = `档位复判 ${res.items.length} 个词 / ${total} 条义项（每条三票，预计 ${plan}）：默认全勾；展开每条的依据能看每一步命中了什么。`;
  panel.append(head);

  const actions = document.createElement('div');
  actions.className = 'row';
  const all = document.createElement('button');
  all.type = 'button';
  all.className = 'btn ghost';
  all.textContent = '全选';
  const none = document.createElement('button');
  none.type = 'button';
  none.className = 'btn ghost';
  none.textContent = '全不选';
  // 清单摆好就自己开跑（与「重构」一致），不用再点一次；停过之后才露出「继续复判」补没跑到的。
  // 「取消」是整块收摊：在飞的投票一起中止，面板收掉，什么也不写回词表。
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'btn';
  more.textContent = '继续复判';
  more.hidden = true;
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'btn ghost';
  stop.textContent = '终止';
  stop.hidden = true;
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn ghost';
  cancel.textContent = '取消';
  const status = document.createElement('span');
  status.className = 'save-state';
  actions.append(all, none, more, stop, cancel, status);
  panel.append(actions);

  const list = document.createElement('ul');
  list.className = 'preview';
  for (const item of res.items) {
    const group = document.createElement('li');
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = item.covered === 0 ? '参考词表未收录' : `有 ${item.covered} 条参考档位`;
    const title = document.createElement('strong');
    title.textContent = item.word;
    group.append(title, tag);
    if (item.covered) group.append(document.createTextNode(levelSourceLine(item.referenceLevels).join(' · ')));
    list.append(group);
    item.senses.forEach((sense, i) => {
      const row = levelRow(item, sense, i);
      rows.push(row.api);
      list.append(row);
    });
  }
  panel.append(list);
  fitPreview(list);

  const commit = document.createElement('button');
  commit.type = 'button';
  commit.className = 'btn primary';
  commit.textContent = '确认写入';
  const done = document.createElement('span');
  done.className = 'save-state';
  const foot = document.createElement('div');
  foot.className = 'row';
  foot.append(commit, done);
  panel.append(foot);

  const chosen = () => rows.filter((r) => r.pick.checked && r.to !== undefined);
  all.addEventListener('click', () => {
    for (const r of rows) if (!r.pick.disabled) r.pick.checked = true;
  });
  none.addEventListener('click', () => {
    for (const r of rows) r.pick.checked = false;
  });

  // 「终止」只关连接：服务端跟着停掉还在跑的那些投票，已经跑完的结果原样留着；没跑的那些不记
  // r.to，所以停过之后「继续复判」会露出来，从它们接着跑。
  let controller = null;
  stop.addEventListener('click', () => {
    stop.disabled = true;
    status.textContent = '正在终止…';
    status.className = 'save-state';
    controller?.abort();
  });

  // 「取消」是整块收摊：在飞的投票一并中止，面板收掉、什么也不写回词表，工具栏那把锁随之解开。
  const closePanel = () => {
    controller?.abort();
    panel.hidden = true;
    panel.innerHTML = '';
    panelLock = false;
    deps.syncSelection();
  };
  cancel.addEventListener('click', () => {
    closePanel();
    toast('已取消复判，未写盘');
  });

  const run = async () => {
    const targets = rows.filter((r) => r.to === undefined);
    if (!targets.length) return;
    more.hidden = true;
    stop.hidden = false;
    stop.disabled = false;
    // 复判投票也算一条批量：跑着的时候工具栏那几个按钮一起锁住。
    batchBusy = true;
    deps.syncSelection();
    const meter = usageMeter();
    status.textContent = `正在复判 ${targets.length} 条义项，结果逐条回填（随时可终止）`;
    status.className = 'save-state';
    controller = new AbortController();
    let ok = 0;
    let stopped = false;
    // 收尾放在 finally：中间出什么事，这把锁与用量表都得放掉——它俩只在这一条路上复位。
    try {
      // 分块并发（√n 一块）：一次跑完几十条要等太久，全并发又会把上游打爆。
      // 一批 8 条一起问（D37）：固定那份规则只摊一次，比逐条问省得多。
      await voteAll(
        targets.map((r) => ({ r, target: { word: r.item.word, sense: r.index } })),
        {
          model: $('#model').value,
          signal: controller.signal,
          onRow: ({ r }, res2, error) => {
            const cut = controller.signal.aborted;
            if (!res2 || !res2.level) {
              // 被终止的那几条不算失败：它们只是还没跑，接着跑一轮就会补上。
              r.out.textContent = cut ? '已终止，还没跑' : `复判失败：${error ? error.message : '这条没定出档位'}`;
              r.out.className = cut ? 'save-state' : 'save-state bad';
              return;
            }
            r.to = res2.level;
            r.card.api.update({ level: res2.level, vote: res2, trace: res2.trace });
            r.move.textContent = `${r.level ? `#${r.level} → ` : ''}#${res2.level}`;
            r.out.textContent = `${res2.agree}/${res2.valid} 票一致${
              res2.votes.length > res2.valid ? `（${res2.votes.length - res2.valid} 票空）` : ''
            }`;
            if (res2.from !== res2.level) ok += 1;
          },
          onProgress: (n, total) => {
            status.textContent = `复判中 ${n}/${total}…${meter.text()}`;
            status.className = 'save-state';
          },
        },
      );
      stopped = controller.signal.aborted;
    } finally {
      meter.stop();
      controller = null;
      stop.hidden = true;
      batchBusy = false;
      deps.syncSelection();
    }
    const left = targets.filter((r) => r.to === undefined).length;
    for (const r of targets) {
      if (r.to === undefined && !r.out.textContent) r.out.textContent = stopped ? '已终止，还没跑' : '没跑成';
    }
    done.textContent = '';
    if (!left) {
      // 跑完的收尾只弹一次（跑完的条数与「还剩几条」不同：后者是在等他点继续，留在原地）
      report(status, `复判完成 · ${ok} 条档位会变`);
    } else {
      more.hidden = false;
      status.textContent = stopped
        ? `已终止 · 跑完 ${targets.length - left}/${targets.length}，还剩 ${left} 条`
        : `有 ${left} 条没跑成 · 再点一次重试`;
      status.className = stopped ? 'save-state' : 'save-state bad';
    }
  };
  more.addEventListener('click', () => run());

  commit.addEventListener('click', async () => {
    // 写回只改档位，而且只改**勾上的**那些（勾选框管的是写不写回去，不是跑不跑）：其余字段照抄
    // 清单里的现状，一次写盘一份备份。
    const picked = chosen();
    if (!picked.length) {
      report(done, '没有勾选任何有结果的义项', true);
      return;
    }
    const byWord = new Map();
    const changedWords = new Set();
    for (const r of picked) {
      if (!byWord.has(r.item.word)) {
        byWord.set(r.item.word, {
          word: r.item.word,
          checked: r.item.checked,
          senses: r.item.senses.map((s) => ({
            level: s.level,
            definition: s.definition,
            chinese: s.chinese,
            example: s.example,
            checked: s.checked,
          })),
        });
      }
      const item = byWord.get(r.item.word);
      if (item.senses[r.index].level !== r.to) changedWords.add(r.item.word);
      item.senses[r.index].level = r.to;
    }
    if (!changedWords.size) {
      report(done, '没有档位变化，未写盘');
      return;
    }
    const items = [...byWord.values()].filter((item) => changedWords.has(item.word));
    commit.disabled = true;
    done.textContent = '写入中…';
    done.className = 'save-state';
    try {
      const out = await api('/api/level/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      report(
        done,
        `档位已重定 ${out.changed} 个词${out.failed.length ? ` · 跳过 ${out.failed.length}` : ''}${out.backup ? ` · 备份 ${out.backup}` : ''}`,
        out.failed.length > 0,
      );
      deps.selected.clear();
      await deps.loadEntries();
      if (!out.failed.length) {
        // 写完了就整块收摊：工具栏那把锁跟着解开，好接着跑下一批。
        closePanel();
        return;
      }
    } catch (e) {
      report(done, `写入失败：${e.message}`, true);
    }
    // 还有没写成的：面板留着，按钮放行，好让你改完再写一次。
    commit.disabled = false;
  });

  // 摆好就开跑。
  run();
}

async function markSelection(checked) {
  const words = [...deps.selected];
  if (!words.length) return;
  // 批量标记也是一条批量：跑着的这一下里，其余批量按钮照 D41 的规矩一起锁住。
  batchBusy = true;
  deps.syncSelection();
  try {
    const res = await api('/api/commit-mastery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ words, checked }),
    });
    await deps.loadEntries();
    const done = checked ? '标记为已掌握' : '标记为未掌握';
    const skipped = res.skipped.length ? `，跳过 ${res.skipped.map((s) => s.word).join('、')}` : '';
    const tail = res.backup ? `备份 ${res.backup}` : '状态没变，未写盘';
    toast(`已${done} ${res.changed} 个词${skipped} · ${tail}`, res.skipped.length ? 'bad' : 'ok');
  } catch (e) {
    toast(`批量标记失败：${e.message}`, 'bad');
  } finally {
    batchBusy = false;
    deps.syncSelection();
  }
}

async function refactorSelection() {
  const words = [...deps.selected];
  if (!words.length) return;
  const stop = $('#refactorStop');
  const out = $('#refactorProgress');
  // 一次超过 100 个词先确认（D55）：一个词一次生成 + 每条义项三票，词数线性放大调用与
  // token。布防时进度行换成量级警告，放行后由后续的进度文案盖掉。
  const plan = estimate({
    entries: words.length,
    senses: words.reduce((n, w) => n + (state.entries.find((e) => e.word === w)?.senses.length || 0), 0),
  });
  if (!bigBatchGate($('#refactorBtn'), { count: words.length, label: `确认重构 ${words.length} 个` })) {
    out.textContent = `一次重构 ${words.length} 个词，预计 ${plan}——确认没问题就再点一次（5 秒内有效）`;
    return;
  }
  batchBusy = true;
  deps.syncSelection();
  stop.hidden = false;
  stop.disabled = false;
  // 用量表在 try **外面**声明：finally 是另一层作用域，看不见 try 里 const 出来的东西。这里踩过——
  // `meter.stop()` 一抛 ReferenceError，finally 后面的解锁就全不执行了，按钮一直灰到刷新页面。
  let meter = null;
  // 整段包在 try 里：中间任何一处抛（建面板、发请求、收尾），那几个按钮都必须解锁，
  // 不能就这么锁死到刷新页面为止。
  try {
    // 先把清单摆出来：这一步只读本地数据，不调模型，所以点下去立刻能看到 N 行。
    const panel = openRefactorPanel(
      words.map((word) => state.entries.find((e) => e.word === word) || { word, senses: [] }),
    );
    const slotOf = new Map(panel.slots.map((slot) => [slot.entry.word, slot]));
    meter = usageMeter();
    out.textContent = `正在重构 ${words.length} 个词（随时可终止）`;
    const controller = new AbortController();
    refactorStop = controller;
    const results = await inChunks(
      words,
      async (word) => {
        const slot = slotOf.get(word);
        slot.status('生成中…');
        const proposal = await api('/api/refactor', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ word, model: $('#model').value }),
          signal: controller.signal,
        });
        // 义项一回来就先摆出来（档位待定、查表命中已经有），随后每定完一条就地更新那一条。
        slot.showSenses(proposal.senses, proposal.trace, proposal.pointers);
        slot.status('定档中…');
        // 信号一路传进定档：一个词内部那几条义项也一起停，不留半截在跑。
        return withLevels(
          proposal,
          {
            onSense: (i, sense) => slot.updateSense(i, sense),
            onStep: (done, total) => slot.status(total > 1 ? `定档中 ${done}/${total}…` : '定档中…'),
          },
          controller.signal,
        );
      },
      (n, total) => {
        out.textContent = `重构并定档 ${n}/${total}…${meter.text()}`;
      },
      controller.signal,
    );
    const stopped = results.some((r) => r.aborted);
    const failed = new Set();
    for (const r of results) {
      if (r.ok) {
        slotOf.get(r.item).done(r.value);
        continue;
      }
      // 被终止的那些不算失败，别拿它们刷红条：连着的请求本来就是我们自己掐的。
      if (r.aborted) continue;
      failed.add(r.item);
      slotOf.get(r.item).status(`重构失败：${r.error.message}`, true);
      toast(`${r.item} 重构失败：${r.error.message}`, 'bad');
    }
    // 没跑到的行要说清是为什么，别让它们一直挂着「排队中」。
    for (const slot of panel.slots) {
      if (slot.item || failed.has(slot.entry.word)) continue;
      slot.status(stopped ? '已终止，还没跑' : '没跑成');
    }
    const ready = results.filter((r) => r.ok).length;
    panel.say(stopped ? '上一轮中途终止' : '');
    report(
      out,
      `${
        stopped
          ? `已终止 · 跑完 ${ready}/${words.length} 个词`
          : ready
            ? `本轮完成 ${ready}/${words.length}`
            : '没有拿到任何建议'
      }${meter.text()}`,
    );
  } catch (e) {
    report(out, `重构失败：${e.message}`, true);
  } finally {
    meter?.stop();
    refactorStop = null;
    batchBusy = false;
    stop.hidden = true;
    stop.disabled = false;
    deps.syncSelection();
  }
}

async function levelPlan() {
  const words = [...deps.selected];
  if (!words.length) return;
  const btn = $('#levelBtn');
  const out = $('#refactorProgress');
  btn.disabled = true;
  out.textContent = `查参考档位：${words.length} 个词…`;
  try {
    const res = await api('/api/level/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ words }),
    });
    if (res.missing.length) report(out, `${res.missing.length} 个词在词表里查不到，已跳过`);
    else out.textContent = '';
    renderLevelPanel(res);
  } catch (e) {
    report(out, `读取失败：${e.message}`, true);
  } finally {
    // 别在这里直接点亮：清单已经摆出来了，这个按钮得跟着 panelLock 一起关着。
    deps.syncSelection();
  }
}

// vocab-list 在模块装载末尾调用这里，把选中集合与两个回调交进来；批量按钮的监听也在这里挂。
export function initBatchPanels({ selected, syncSelection, loadEntries }) {
  deps = { selected, syncSelection, loadEntries };
  $('#markChecked').addEventListener('click', () => markSelection(true));
  $('#markUnchecked').addEventListener('click', () => markSelection(false));
  $('#refactorBtn').addEventListener('click', refactorSelection);
  $('#levelBtn').addEventListener('click', levelPlan);
  $('#refactorStop').addEventListener('click', () => {
    if (!refactorStop) return;
    $('#refactorStop').disabled = true;
    $('#refactorProgress').textContent = '正在终止…';
    refactorStop.abort();
  });
}
