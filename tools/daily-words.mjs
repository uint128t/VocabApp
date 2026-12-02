import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../config.js';
import { computeToday, NEW_WORDS_PER_DAY, WORDS_PER_WEEKEND } from '../today.js';
import { LOG_NAME, WRITING_NAME } from '../sync.js';

// 每日提醒（§7.4 段③）：到点算一遍今日账，弹一条 Windows 通知。用完就退出，不留常驻进程，
// 也不要开机自启——调度交给系统的「任务计划程序」，注册命令本脚本会打印，但不替你注册。
//
//   node tools/daily-words.mjs              只算并打印今天的账
//   node tools/daily-words.mjs --json       同样内容，机器读的 JSON
//   node tools/daily-words.mjs --notify     算完再弹一条系统通知（只有 Windows 弹得出来）
//   node tools/daily-words.mjs --vocab-file <路径>  词表不在设置里那份时用这个
//   node tools/daily-words.mjs --date 2026-12-05    按那一天算（周末是另一套话）
//
// 数字与「今日」面板同源（today.js 的 computeToday），两边不会各说一套。

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};
const read = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};

const config = loadConfig({ dir: path.resolve(HERE, '..') });
const settings = JSON.parse(read(config.settingsFile) || '{}');
const vocabFile = opt('--vocab-file') || settings.vocabFile || null;

if (!vocabFile) {
  console.error('词表路径没处取：设置里没有 vocabFile，也没给 --vocab-file。');
  process.exit(2);
}
let entries;
try {
  const { parse } = await import('../vocab.js');
  const parsed = parse(fs.readFileSync(vocabFile, 'utf8'));
  if (parsed.errors.length) {
    console.error(`词表有解析不了的行（第 ${parsed.errors.slice(0, 3).map((e) => e.line).join('、')} 行），今天先不算。`);
    process.exit(2);
  }
  entries = parsed.entries;
} catch (e) {
  console.error(`词表读不出来：${e.message}`);
  process.exit(2);
}

const dir = path.dirname(vocabFile);
// 正午取时刻：到期与星期都按本地日算，卡在凌晨的时区边界上会算成前一天。
const dayArg = opt('--date');
const now = dayArg ? new Date(`${dayArg}T12:00:00`).getTime() : Date.now();
if (Number.isNaN(now)) {
  console.error(`--date 要写成 YYYY-MM-DD，收到的是「${dayArg}」。`);
  process.exit(2);
}
const book = computeToday({
  entries,
  logText: read(path.join(dir, LOG_NAME)),
  writingText: read(path.join(dir, WRITING_NAME)),
  now,
  newPerDay: Number(settings.newWordsPerDay) || NEW_WORDS_PER_DAY,
  perWeekend: Number(settings.wordsPerWeekend) || WORDS_PER_WEEKEND,
});
const { counts } = book;
const words = (list, n = 5) => list.slice(0, n).map((x) => x.word).join('、') || '（无）';

const body =
  book.day === 'weekend'
    ? `今天练产出：${words(book.writing.items, WORDS_PER_WEEKEND)}${counts.writing < WORDS_PER_WEEKEND ? `（就这些了）` : ''}`
    : `新词 ${counts.newWords} 个（${words(book.newWords)}）· 到期 ${counts.due} 个${counts.promotions ? ` · 可标记掌握 ${counts.promotions}` : ''}`;
const title = `VocabApp · ${book.date}${book.day === 'weekend' ? ' 周末' : ''}`;

if (flag('--json')) {
  console.log(JSON.stringify({ ...book, title, body }, null, 2));
} else {
  console.log(title);
  console.log(body);
  if (book.day === 'weekday') console.log(`池子里还有 ${book.pool} 个词没进复习。`);
  console.log(`打开 http://127.0.0.1:${settings.port || 5317}/ 就能做。`);
}

if (!flag('--notify')) process.exit(0);

if (process.platform !== 'win32') {
  console.error('这个脚本只会弹 Windows 通知；别的系统请自己接 notify-send 之类的。');
  process.exit(1);
}
// 只走 WinRT 的 ToastNotificationManager，参数全部走环境变量传进去：词表里的内容永不拼进命令文本。
const ps = [
  '[Environment]::SetEnvironmentVariable("VOCAB_DAILY_TITLE", $env:VOCAB_DAILY_TITLE, "Process")',
  '[Environment]::SetEnvironmentVariable("VOCAB_DAILY_BODY", $env:VOCAB_DAILY_BODY, "Process")',
  '$t = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '$u = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]',
  '$x = New-Object $u',
  '$x.LoadXml(("<toast><visual><binding template=\\"ToastGeneric\\"><text>" + $env:VOCAB_DAILY_TITLE + "</text><text>" + $env:VOCAB_DAILY_BODY + "</text></binding></visual></toast>"))',
  '$t.CreateToastNotifier().Show((New-Object $t $x))',
].join('; ');
const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
  stdio: 'inherit',
  env: { ...process.env, VOCAB_DAILY_TITLE: title, VOCAB_DAILY_BODY: body },
  windowsHide: true,
  timeout: 20000,
});
if (r.status !== 0) {
  console.error(`通知没弹出来（powershell 退出码 ${r.status}）。今天的内容就是上面那几行。`);
  process.exit(1);
}
console.log('已弹一条通知。');
