// 把真表导成工作台 JSON：每词 {word, chapter, mastery, senses:[{level,definition,chinese,example,checked}]}。
// 用法：node tools/vocab-edits/export.mjs <输出.json>
// 词表路径从 settings.json 的 vocabFile 读（与运行中的服务同源），只读不写。
import { parse } from '../../vocab.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const outPath = process.argv[2];
if (!outPath) {
  console.error('用法：node tools/vocab-edits/export.mjs <输出.json>');
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// 沙盒演练：像服务一样用 VOCAB_SETTINGS_FILE 指一份副本 settings（其 vocabFile 指向沙盒词表）。
const settingsPath = process.env.VOCAB_SETTINGS_FILE || join(root, 'settings.json');
const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
if (!settings.vocabFile) {
  console.error('settings 里没有 vocabFile');
  process.exit(1);
}
const text = readFileSync(settings.vocabFile, 'utf8');
const { entries, errors } = parse(text);
if (errors.length) {
  console.error('词表解析出错，先修好再导出：', JSON.stringify(errors));
  process.exit(1);
}
const data = entries.map((e) => ({
  word: e.word,
  chapter: e.chapter,
  mastery: e.mastery,
  senses: e.senses.map((s) => ({
    level: s.level,
    definition: s.definition,
    chinese: s.chinese || '',
    example: s.example,
    checked: s.checked,
  })),
}));
writeFileSync(outPath, JSON.stringify(data, null, 1), 'utf8');
console.log(`导出 ${data.length} 词 · ${data.reduce((n, e) => n + e.senses.length, 0)} 条义项 -> ${outPath}`);
