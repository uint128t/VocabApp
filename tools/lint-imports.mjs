// 未用导入扫描：每个 import 名在文件其余部分的出现次数 ≤1（仅 import 行）≈ 未用。
// 用法：node tools/lint-imports.mjs
// 跳过依赖、工作树与移动端构建产物（mobile/www、android assets 都是构建时拷贝的副本）。
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SKIP = [
  'node_modules',
  'worktrees',
  '.git',
  '.trash',
  join('mobile', 'www'),
  join('mobile', 'android', 'app', 'build'),
  join('mobile', 'android', 'app', 'src', 'main', 'assets'),
  join('mobile', 'android', 'build'),
  join('mobile', 'android', '.gradle'),
];

const files = new Set();
const walk = (dir) => {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (SKIP.some((s) => p === s || p.startsWith(`${s}/`) || p.startsWith(`${s}\\`))) continue;
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.m?js$/.test(f)) files.add(p);
  }
};
walk('.');

let hits = 0;
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  const imports = [...src.matchAll(/import\s+(?:\{([^}]+)\}|(\w+))(?:\s*,\s*\{([^}]+)\})?\s+from/g)];
  const unused = [];
  for (const m of imports) {
    const names = [...(m[1] || '').split(','), ...(m[3] || '').split(','), m[2]]
      .filter(Boolean)
      .map((n) => n.trim().split(/\s+as\s+/).pop())
      .filter((n) => n && n !== 'node:test');
    for (const n of names) {
      // \b 不认 $，标识符两侧的边界要按 [A-Za-z0-9_$] 判。
      const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`, 'g');
      const uses = [...src.matchAll(re)].length;
      if (uses <= 1) unused.push(n);
    }
  }
  if (unused.length) { console.log(`${f.replace(/\\/g, '/')} 未用导入: ${unused.join(', ')}`); hits += 1; }
}
console.log(hits ? `共 ${hits} 个文件有未用导入` : '无未用导入');