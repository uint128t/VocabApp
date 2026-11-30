// 顶栏的同步芯片与浮层（D68）：芯片只报「现在是什么状态」，动手都在浮层里——立即同步、
// 首次同步那一次三选一、逐词拍板冲突。远端的内容落到本机之后把词表重读一遍，界面不留在旧数据上。

import { $, api, toast, report, diffView, fitChrome } from './core.js';

let reloadVocab = async () => {};

export function initSync(deps) {
  if (deps?.reloadVocab) reloadVocab = deps.reloadVocab;
}

const RESULT = { ok: '一切同步', conflicts: '有冲突没推', error: '上次失败', firstChoice: '等你定一次' };
const when = (iso) =>
  iso ? new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '还没跑过';

// [文字, 状态类]：跑着与冲突优先，其次才是「本机有东西没推上去」。
function chipOf(s) {
  if (!s.enabled) return null;
  if (s.running) return ['同步中', 'busy'];
  if (s.conflicts.length) return [`${s.conflicts.length} 处冲突`, 'bad'];
  if (s.lastResult === 'error') return ['失败', 'bad'];
  if (s.lastResult === 'firstChoice') return ['要先定一次', 'bad'];
  if (s.dirty) return ['待同步', 'busy'];
  return ['已同步', ''];
}

let status = null;
let open = false;
let seenApplied;
let busy = false;

function paintChip() {
  const btn = $('#syncChip');
  const chip = status ? chipOf(status) : null;
  btn.hidden = !chip;
  if (!chip) {
    $('#syncSheet').hidden = true;
    return;
  }
  const [label, kind] = chip;
  btn.textContent = label;
  btn.className = `btn ghost sync-chip${kind ? ` sync-${kind}` : ''}${open ? ' on' : ''}`;
  btn.title = `${status.repo} · 上次同步 ${when(status.lastSync)}`;
  fitChrome();
}

function line(parent, cls, content) {
  const p = document.createElement('p');
  p.className = cls;
  p.textContent = content;
  parent.append(p);
  return p;
}

function makeBtn(label, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn ${cls}`;
  b.textContent = label;
  b.disabled = busy;
  b.addEventListener('click', onClick);
  return b;
}

// 远端的内容落到本机（lastApplied 变了）就重读词表并报一次。首轮只记基准，不追叙历史。
async function absorb(s) {
  if (seenApplied === undefined) {
    seenApplied = s.lastApplied ?? null;
    return false;
  }
  if (!s.lastApplied || s.lastApplied === seenApplied) return false;
  seenApplied = s.lastApplied;
  await reloadVocab();
  toast('拉下了远端的改动，词表已重读');
  return true;
}

async function settle(state, s) {
  if (await absorb(s)) return;
  const result = RESULT[s.lastResult] || s.lastResult || '没结果';
  report(state, s.lastResult === 'error' ? `${result}：${s.lastError?.message || ''}` : `${result} · ${when(s.lastSync)}`);
}

async function run(state, label, body) {
  if (busy) return;
  busy = true;
  paintChip();
  state.textContent = label;
  state.className = 'save-state';
  try {
    status = await api('/api/sync/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await settle(state, status);
  } catch (e) {
    report(state, `同步失败：${e.message}`, true);
  } finally {
    busy = false;
    paintChip();
    if (open) renderSheet();
  }
}

async function pick(word, side, row) {
  if (busy) return;
  busy = true;
  for (const b of row.querySelectorAll('button')) b.disabled = true;
  const note = document.createElement('span');
  note.className = 'save-state';
  note.textContent = side === 'ours' ? '留着本机这一版…' : '换上远端这一版…';
  row.append(note);
  try {
    status = await api('/api/sync/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ word, side }),
    });
    await settle(note, status);
  } catch (e) {
    report(note, `没改成：${e.message}`, true);
  } finally {
    busy = false;
    paintChip();
    if (open) renderSheet();
  }
}

function renderConflicts(box) {
  for (const c of status.conflicts) {
    const item = document.createElement('div');
    item.className = 'mig-item';
    const title = document.createElement('div');
    title.className = 'mig-item-head';
    title.textContent = c.word;
    const badge = document.createElement('span');
    badge.className = 'tag mig-tag-conflict';
    badge.textContent = c.ours === null ? '本机删了它' : c.theirs === null ? '远端删了它' : '两边不同';
    title.append(' ', badge);
    item.append(title);
    if (c.ours === null || c.theirs === null) line(item, 'sync-line', '有一边已经把这个词删掉：留下就是保留这一版，去掉就是照另一边删。');
    else item.append(diffView(c.ours, c.theirs));
    const row = document.createElement('div');
    row.className = 'row';
    row.append(
      makeBtn('保留本机', 'primary', () => pick(c.word, 'ours', row)),
      makeBtn('采用远端', 'ghost', () => pick(c.word, 'theirs', row)),
    );
    item.append(row);
    box.append(item);
  }
}

// 首次同步的三选一：本机还没有对照基准，而远端已经有一份词表。
function renderFirstChoice(box, state) {
  const wrap = document.createElement('div');
  wrap.className = 'sync-ask';
  line(wrap, 'sync-line', '第一次同步：远端已有一份词表，本机还没有对照的基准，先定一次谁作准。');
  const row = document.createElement('div');
  row.className = 'row';
  const go = (first, label, state) =>
    makeBtn(label, first === 'remote' ? 'primary' : 'ghost', () => run(state, '按选定的那份合…', { first }));
  row.append(go('remote', '以远端为准', state), go('local', '以本机为准', state), go('merge', '逐词比对', state));
  wrap.append(row);
  box.append(wrap);
}

function renderSheet() {
  const box = $('#syncSheet');
  if (!open || !status || !status.enabled) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.innerHTML = '';
  box.hidden = false;

  const top = document.createElement('div');
  top.className = 'sync-sheet-head';
  const title = document.createElement('strong');
  title.textContent = status.repo;
  const sub = document.createElement('span');
  sub.className = 'save-state';
  sub.textContent = `${status.branch || 'main'} · 上次 ${when(status.lastSync)}`;
  top.append(title, sub);
  box.append(top);

  const state = document.createElement('span');
  state.className = 'save-state';

  if (!status.localOk) line(box, 'sync-line bad', '本机词表现在读不出来，先把它修好再同步。');
  if (status.lastResult === 'error' && status.lastError) line(box, 'sync-line bad', `上次没成：${status.lastError.message}`);
  // 退避期间芯片一直停在「失败」，不说清像是不再管了
  if (status.nextTry) {
    const mins = Math.max(1, Math.round((Date.parse(status.nextTry) - Date.now()) / 60000));
    line(box, 'sync-line', `约 ${mins} 分后自己再试一轮；修好了点「立即同步」马上试。`);
  }
  if (status.lastResult === 'firstChoice') renderFirstChoice(box, state);
  if (status.conflicts.length) {
    line(box, 'sync-line', `${status.conflicts.length} 处冲突，选完之前不推`);
    renderConflicts(box);
  }

  const foot = document.createElement('div');
  foot.className = 'row';
  foot.append(
    makeBtn(status.dirty ? '同步（本机有改动）' : '立即同步', 'primary', () => run(state, '同步中…', {})),
    makeBtn('收起', 'ghost', closeSheet),
    state,
  );
  box.append(foot);
}

function openSheet() {
  open = true;
  paintChip();
  renderSheet();
  refreshSyncChip();
}

function closeSheet() {
  open = false;
  paintChip();
  renderSheet();
}

async function refreshSyncChip() {
  try {
    const s = await api('/api/sync');
    status = s;
    if (!s.enabled) open = false;
    // 后台那一轮可能刚把远端的改动落进本机，界面不能继续摆旧数据
    else await absorb(s);
  } catch {
    /* 服务在忙就别打扰，下一轮再对 */
  }
  paintChip();
  if (open) renderSheet();
}

$('#syncChip').addEventListener('click', () => (open ? closeSheet() : openSheet()));

// 浮层外面点一下就收起：触屏没有悬浮，收起的入口不能只有那颗芯片。
document.addEventListener('click', (ev) => {
  if (open && !ev.target.closest('#syncSheet') && !ev.target.closest('#syncChip')) closeSheet();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && open) closeSheet();
});

// 切后台那一刻把自己这份推出去：手机随时可能被系统杀掉，排在防抖里的那次就没了。
// 这里不看 status.dirty——它是最多 15 秒前刷的，刚勾完词就切走时恰恰是脏的，
// 判错了就把这次推送省掉。没脏也就多花一个读 ref 的请求。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && status?.enabled) {
    fetch('/api/sync/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', keepalive: true }).catch(() => {});
  }
});

setInterval(refreshSyncChip, 15000);
refreshSyncChip();

export { refreshSyncChip };
