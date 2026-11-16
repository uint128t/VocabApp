// 把一份编辑表安全地写回真词表。编辑表是「每词的完整义项终稿」：
//   [{ word, senses: [{ level, definition, chinese?, example, checked }] }]
// 规矩（与 README §2 与服务的写盘路径一致）：
//   - 每词先过格式硬校验（档位六档、释义 1–8 词小写无句号无分号无 " - "、例句 ≤14 词以句号结尾无 " - "）
//   - 逐词走 vocab.planSetEntry 外科手术式行编辑（服务端 commit-edit 同一条路径）
//   - 写盘前把旧表整份拷进 backups/（沿用服务的命名 Vocabulary.<ISO>.md）
//   - 一次 applyEdits + tmp/rename 原子写；写完重解析零错误、逐词核对、字母序核对
//   - --dry 只出报告不写盘
// 用法：node tools/vocab-edits/apply.mjs <edits.json> [--dry]
import { parse, planSetEntry, planInsertEntry, planDeleteEntry, applyEdits, sortKey } from '../../vocab.js';
import { readFileSync, writeFileSync, copyFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const editsPath = process.argv[2];
const dry = process.argv.includes('--dry');
if (!editsPath) {
  console.error('用法：node tools/vocab-edits/apply.mjs <edits.json> [--dry]');
  process.exit(1);
}

const LEVELS = new Set(['A1', 'A2', 'B1', 'B2', 'C1', 'C2']);
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// 沙盒演练：VOCAB_SETTINGS_FILE / VOCAB_BACKUP_DIR 与服务的环境变量约定一致。
const settingsPath = process.env.VOCAB_SETTINGS_FILE || join(root, 'settings.json');
const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
const SRC = settings.vocabFile;
const BACKUP_DIR = process.env.VOCAB_BACKUP_DIR || settings.backupDir || join(root, 'backups');

const edits = JSON.parse(readFileSync(editsPath, 'utf8'));
if (!Array.isArray(edits) || !edits.length) {
  console.error('编辑表必须是形如 [{word, senses:[…]}] 的非空数组');
  process.exit(1);
}

const problems = [];
const text0 = readFileSync(SRC, 'utf8');
if (text0.includes('\r\n')) {
  console.error('意外：当前文件是 CRLF（本工具按 LF 处理），先确认来源再动手');
  process.exit(1);
}
const byWord = new Map(parse(text0).entries.map((e) => [e.word, e]));

const report = [];
// 逐条对滚动中的工作文本现算现应用：同区域的多条插入会互相挤位，对同一份快照
// 批量算锚点必然乱序（lookout/lockdown 踩过）。每条算完立即 applyEdits，下一条
// 基于新文本重新定位——与服务的「写前重读」同一教义。
let working = text0;
for (const item of edits) {
  const word = item?.word;
  // 整条删除（{word, remove:true}）：写盘前备份照常，验证按「该词已不在」核。
  if (word && item.remove) {
    const del = planDeleteEntry(working, word);
    if (del.error) { report.push([word, `SKIP ${del.error.code}: ${del.error.message}`]); continue; }
    working = applyEdits(working, del.edits);
    report.push([word, 'OK 整条删除']);
    continue;
  }
  const senses = item?.senses;
  if (!word || !Array.isArray(senses) || !senses.length) {
    report.push([word || '(无词头)', 'SKIP 形状不对']);
    continue;
  }
  const e = byWord.get(word);
  // e 为空 = 新词，走 planInsertEntry；不再当错误跳过。
  // 格式硬校验（planSetEntry 还会再校一遍，这里提前给可读的错）
  let bad = false;
  senses.forEach((s, i) => {
    const tag = `${word}#${i + 1}`;
    const d = String(s?.definition ?? '');
    const ex = String(s?.example ?? '');
    if (!LEVELS.has(s?.level)) { report.push([tag, `SKIP 档位 ${s?.level}`]); bad = true; }
    const w = d.split(/\s+/).filter(Boolean);
    if (!w.length || w.length > 8) { report.push([tag, `SKIP 释义词数 ${w.length}`]); bad = true; }
    if (/[.;]$/.test(d) || d.includes(';') || d.includes(' - ')) { report.push([tag, `SKIP 释义格式：${d}`]); bad = true; }
    if (d && d[0] !== d[0].toLowerCase()) { report.push([tag, `SKIP 释义大写开头：${d}`]); bad = true; }
    if (ex.split(/\s+/).filter(Boolean).length > 14) { report.push([tag, 'SKIP 例句超 14 词']); bad = true; }
    if (!/\.$/.test(ex) || ex.includes(' - ')) { report.push([tag, `SKIP 例句格式：${ex}`]); bad = true; }
    if (typeof s?.checked !== 'boolean') { report.push([tag, 'SKIP 缺 checked']); bad = true; }
  });
  if (bad) continue;
  const defs = senses.map((s) => s.definition);
  if (new Set(defs).size !== defs.length) { report.push([word, 'SKIP 同词内释义重复']); continue; }

  // 词头改名（item.renameTo）：删旧条目 + 按新词头插入，勾选与档位随 senses 平移。
  // 词表里没有的词按新条目插入（planInsertEntry 返回单个 Edit）；有的走行内重写（返回 {edits}）。
  let newEdits = [];
  if (item.renameTo) {
    const del = planDeleteEntry(working, word);
    if (del.error) { report.push([word, `SKIP ${del.error.code}: ${del.error.message}`]); continue; }
    working = applyEdits(working, del.edits);
    const edit = planInsertEntry(working, { word: item.renameTo, senses });
    if (edit.error) { report.push([word, `SKIP 改名 ${item.renameTo}: ${edit.error.code}: ${edit.error.message}`]); continue; }
    working = applyEdits(working, [edit]);
    report.push([word, `OK 改名 ${word} -> ${item.renameTo}（${senses.length} 条义项）`]);
  } else if (e) {
    const plan = planSetEntry(working, word, { senses });
    if (plan.error) { report.push([word, `SKIP ${plan.error.code}: ${plan.error.message}`]); continue; }
    if (plan.noop) { report.push([word, 'SKIP noop']); continue; }
    newEdits = plan.edits;
    report.push([word, `OK ${e.senses.length} -> ${senses.length} 条义项`]);
  } else {
    const edit = planInsertEntry(working, { word, senses });
    if (edit.error) { report.push([word, `SKIP ${edit.error.code}: ${edit.error.message}`]); continue; }
    newEdits = [edit];
    report.push([word, `OK 新增 ${senses.length} 条义项`]);
  }
  if (newEdits.length) working = applyEdits(working, newEdits);
}

const ok = report.filter(([, m]) => m.startsWith('OK'));
const skipped = report.filter(([, m]) => !m.startsWith('OK'));
console.log(`待写=${ok.length} 跳过=${skipped.length}`);
for (const [w, m] of skipped) console.log(`  SKIP ${w}\t${m}`);
if (!ok.length) { console.log('没有可写的内容'); process.exit(0); }

let backupPath = '(dry)';
if (dry) {
  console.log('（--dry：不写盘）');
} else {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  backupPath = join(BACKUP_DIR, `Vocabulary.${stamp}.md`);
  copyFileSync(SRC, backupPath);

  const tmp = join(dirname(SRC), `Vocabulary.md.new-${stamp}`);
  writeFileSync(tmp, working, 'utf8');
  renameSync(tmp, SRC);
  console.log(`备份：${backupPath}`);
}

// 验证：重解析零错误、逐词义项数与释义符合编辑表、全表字母序仍严格递增。
if (!dry) {
  const reparsed = parse(readFileSync(SRC, 'utf8'));
  if (reparsed.errors.length) {
    console.error('写盘后解析出错！用备份回滚：', JSON.stringify(reparsed.errors));
    process.exit(1);
  }
  const afterBy = new Map(reparsed.entries.map((e) => [e.word, e]));
  let bad = 0;
  for (const item of ok.length ? edits : []) {
    if (item.remove) {
      if (afterBy.has(item.word)) { console.error(`核对失败：${item.word} 应已删除仍在`); bad += 1; }
      continue;
    }
    const e = afterBy.get(item.renameTo || item.word);
    if (!e || e.senses.length !== item.senses.length) { console.error(`核对失败：${item.word}`); bad += 1; continue; }
    e.senses.forEach((s, i) => {
      if (s.definition !== item.senses[i].definition || s.checked !== item.senses[i].checked || s.level !== item.senses[i].level) {
        console.error(`核对失败：${item.word}#${i + 1}`);
        bad += 1;
      }
    });
  }
  let orderBad = 0;
  let prev = '';
  for (const e of reparsed.entries) { const k = sortKey(e.word); if (prev && k < prev) orderBad += 1; prev = k; }
  console.log(`核对：bad=${bad} orderBad=${orderBad} · 义项总数 ${reparsed.stats.senses.total}`);
  if (bad || orderBad) process.exit(1);
}
console.log('完成');
