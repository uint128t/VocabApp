// 词表释义的机械合规检查：只读，不改文件。检查三类能客观判定的问题——
//   ① 格式硬约束（README §2.3）：释义 1–8 词、小写开头、无句末标点与分号、无 ` - `、无词性标注；
//      例句 ≤14 词且以句号结尾，并含词头自身的屈折形态（不规则变形查 IRREG）
//   ② 释义就是表里的另一个词头（等于偷偷写成「A 见 B」，D10 早已取消同义词链）
//   ③ 同词内两条义项互为改写（实词重叠 ≥70%）
// 判不了的那两类（用词比词头难、能短却写长）交给 `ai.js` 的 ENTRY_RULES 与人工终审。
// 用法：node tools/vocab-edits/check.mjs [词表文件]（默认读 settings.json 的 vocabFile）
import fs from 'node:fs';
import { parse, glossPointers } from '../../vocab.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const settingsPath = process.env.VOCAB_SETTINGS_FILE || join(root, 'settings.json');
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const file = process.argv[2] || settings.vocabFile;
if (!file) {
  console.error('没有词表路径：先在设置页填好，或把文件作为参数传进来');
  process.exit(2);
}

const { entries, errors, stats } = parse(fs.readFileSync(file, 'utf8'));
if (errors.length) {
  console.error(`词表解析就有 ${errors.length} 处错误，先修文件：`, JSON.stringify(errors.slice(0, 5)));
  process.exit(2);
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
// 不规则变形与「去 e 加 -ing」这类光杆前缀判据覆盖不到的形态
const IRREG = {
  blow: ['blew', 'blown'], catch: ['caught'], draw: ['drew', 'drawn'], fall: ['fell', 'fallen'],
  have: ['has', 'had'], spring: ['sprang', 'sprung'], strike: ['struck'], string: ['strung'],
  tear: ['tore', 'torn'], throw: ['threw', 'thrown'], uphold: ['upheld'], weave: ['wove', 'woven'],
  weep: ['wept'], vie: ['vying', 'vied'], wind: ['wound'], "s'mores": ["s'mores"],
};
const stems = (word) => {
  const low = word.toLowerCase();
  const base = low.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((x) => x.length > 2).map((x) => x.slice(0, 4));
  const related = Object.keys(IRREG)
    .filter((k) => k === low || low.startsWith(`${k} `) || k.startsWith(`${low} `) || low.startsWith(k.slice(0, 3)))
    .flatMap((k) => IRREG[k]);
  return [...base, ...related];
};

const hard = [];
const pointer = [];
const pointersOk = [];
const mirror = [];
for (const e of entries) {
  if (e.senses.length > 3) hard.push(`${e.word}：义项 ${e.senses.length} 条（上限 3）`);
  e.senses.forEach((s, i) => {
    const tag = `${e.word}#${i + 1}`;
    const d = String(s.definition || '');
    const ex = String(s.example || '');
    const words = d.trim().split(/\s+/).filter(Boolean);
    if (!words.length || words.length > 8) hard.push(`${tag} 释义 ${words.length} 词：${d}`);
    if (/[.;]$/.test(d) || d.includes(';')) hard.push(`${tag} 释义带句末标点或分号：${d}`);
    if (/^[A-Z]/.test(d)) hard.push(`${tag} 释义大写开头：${d}`);
    if (d.includes(' - ')) hard.push(`${tag} 释义含分隔符：${d}`);
    if (/\((v|n|adj|adv|prep|conj|pron|det|interj)\b/i.test(d)) hard.push(`${tag} 词性标注：${d}`);
    if (s.chinese && s.chinese.replace(/\s/g, '').length > 6) hard.push(`${tag} 中文超 6 字：${s.chinese}`);
    if (ex.split(/\s+/).filter(Boolean).length > 14) hard.push(`${tag} 例句超 14 词：${ex}`);
    if (!/[.]$/.test(ex) || ex.includes(' - ')) hard.push(`${tag} 例句格式：${ex}`);
    const st = stems(e.word);
    const toks = ex.toLowerCase().replace(/[^a-z'\s]/g, ' ').split(/\s+/);
    if (st.length && !toks.some((t) => st.some((p) => t.startsWith(p)))) hard.push(`${tag} 例句未含词头屈折形：${ex}`);
    const hit = glossPointers(entries, [s], e.word)[0];
    if (hit) (hit.tooHard ? pointer : pointersOk).push(`${tag} 「${hit.definition}」= 词头 ${hit.word}（${hit.level}）${hit.tooHard ? '' : ' · ≤B1 放行'}`);
  });
  const list = e.senses.map((s, i) => ({ i: i + 1, set: new Set(norm(s.definition).split(' ').filter((x) => x.length > 2)) }));
  for (let a = 0; a < list.length; a += 1) {
    for (let b = a + 1; b < list.length; b += 1) {
      const inter = [...list[a].set].filter((x) => list[b].set.has(x)).length;
      const union = new Set([...list[a].set, ...list[b].set]).size;
      if (union && inter / union >= 0.7) mirror.push(`${e.word} #${list[a].i} vs #${list[b].i}：${e.senses[list[a].i - 1].definition} ／ ${e.senses[list[b].i - 1].definition}`);
    }
  }
}

console.log(`${entries.length} 词条 / ${stats.senses.total} 义项`);
for (const [label, rows] of [['格式硬约束', hard], ['释义=更高的表内词头', pointer], ['同词内互为改写', mirror]]) {
  console.log(`\n${label}：${rows.length}`);
  for (const r of rows) console.log(`  · ${r}`);
}
if (pointersOk.length) console.log(`
（另有 ${pointersOk.length} 条释义等于 ≤B1 的词头，按 D65 放行）`);
for (const r of pointersOk) console.log(`  · ${r}`);
const bad = hard.length + pointer.length + mirror.length;
console.log(bad ? `\n共 ${bad} 处待修` : '\n三项全零');
process.exit(bad ? 1 : 0);
