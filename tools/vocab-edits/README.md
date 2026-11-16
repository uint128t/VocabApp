# 词表批量改词的工作台（2026-11-03 沉淀）

AI 一次批量改几百个词时，**不能让 AI 直接碰文件**。这套流程把「AI 当评审、程序当笔」分开：模型只出提案（结构化 JSON），机器做格式与一致性校验，人做终审否决，最后走服务自己的 `planSetEntry` 外科手术式写盘。2026-11-03 用它跑过两轮全表（义项合并 211 词、同义词定义风格 346 词），零解析错误、零误伤。

## 流程

```
export.mjs 导出全表 JSON
   → 切块 → AI（subagent）按下面的口径逐词审查，只回提案文件
   → 机械校验（脚本/一次性：词数对齐、单词定义、非词头派生、同词内不撞车、确有变化）
   → 人工终审（生成 old=>new 对照表逐条过目，否决写成 VETO 集合）
   → 定稿编辑表 edits.json（每词完整义项终稿，checked 按继承规则算好）
   → apply.mjs [--dry] 写盘：备份 → planSetEntry → 一次 applyEdits → 原子写 → 重解析逐词核对
```

## 编辑表的形状

```json
[{ "word": "fragile", "senses": [
  { "level": "B1", "definition": "delicate", "example": "Be careful, the glass vase is very fragile.", "checked": true }
] }]
```

每词给**完整的义项终稿**（不是增量 patch）——机器按位置整体替换，杜绝「第几条」这种易错引用。

## 改义项的口径（AI 审查用，2026-11-03 定稿）

**并**：一条义项 = 一个核心意思，不是一条词典细分。一个定义能同时罩住两个候选就并一条；应用对象（血液/谣言/宾客）、搭配、及物与否、字面与引申、措辞**都不构成拆分理由**。锚点：crumble 三种用法并一条；satisfaction 「满足感/需要的满足」并一条；scatter/circulate 三条并一~二条。

**拆**（只有三类）：同形异义（mole 鼹鼠/痣/内奸）、词性不同（antique 名/形/动；动词↔名词对如 insult/compliment/gaze 一律保留）、知其一猜不到其二（sharp 刀快/脑子快/急转弯）。真有就全列，但最多三条。

**定义风格**：有十分常见的同义词就写那一个词（fragile→delicate、commence→begin），没有就保留短语，不硬凑。

**补缺失义项**：只补日常高频且明显缺的（leverage 补「影响力」、lump 补「皮下肿块」）；冷门/术语/古义不补。

## 机器校验清单

- 释义：1–8 词、小写开头、无句末标点、无分号、无 ` - `
- 例句：≤14 词、以句号结尾、无 ` - `、**必须含词头自身的屈折形态**（机械检查易漏不规则变形 went/wound/strung/upheld 与词组内的屈折——这些位置必须人眼核）
- 档位 ∈ 六档；同词内释义不重复；词数与现表逐位对齐；提案与现表完全相同 = NO-OP，丢弃
- **释义撞表内词头**（D65）：被指向的词头最易一档 ≤B1 放行（学习者早认得，一个词的同义正是要的写法）；高于 B1 才要求换成朴素短语。`check.mjs` 按这条判，`/api/draft`、`/api/refactor` 也回同样的 `pointers` 给界面提示

## 终审否决规则（实测沉淀）

- **n/v 两义被同一个同义词吞掉** → 整词弃用（compliment/embrace/gaze/invoice/premiere/ranch 都变成 praise/hug/stare/bill/debut/farm，词性区分没了）
- **同义词过泛或丢语境** → 该位保留原短语（boast#2「值得骄傲的拥有」→have ❌、compromise#1→agreement ❌、commute#2 减刑→reduce ❌、iconic→famous 丢「象征」❌、clock off→finish 丢「下班」❌）
- **同词缩写不算同义**（adverts→ads ❌）
- **agent 把动词义并进名词义** → 弃用该词提案（premiere、sentence 上过当）
- 改稿时留意 agent 的**回归**：提案把原本正确的 n/v 拆分合并掉，原表对就别让它过

## checked（掌握状态）继承规则

- 新释义与旧释义**精确相同** → 沿用原档位/勾选/中文
- **净合并**：被并掉的老义项「全勾才留勾」，落到并出来的第一条上（absorb/grasp 都靠它保住勾）
- **纯新增**义项一律 `[ ]` 未掌握
- **措辞重写（词数不变）**按位置沿用原 checked/level（meditation 这类格式修复不吃掉勾）

## 写盘的不变量

- 词头不动 → 章节与排序不动；写完重跑 `sortKey` 全表核对
- 只动目标词的行块（diff 核对章节标题零触碰）
- 备份先于写盘，命名沿用服务（`Vocabulary.<ISO>.md`）；**任何情况下不删旧文件**——备份/工作台/中间产物都留着，清理等用户确认
- 沙盒先演一遍（改 `VOCAB_SETTINGS_FILE`/`VOCAB_BACKUP_DIR`/`VOCAB_STATE_DIR` + 词表副本 + 独立端口）再动真表

## 重跑

```bash
node tools/vocab-edits/export.mjs work.json          # 导出现状
node tools/vocab-edits/check.mjs                     # 机械合规扫描：格式硬约束 / 释义=另一词头 / 同词内互为改写
# …（AI 审查 + 终审，产出 edits.json）
node tools/vocab-edits/apply.mjs edits.json --dry    # 先看报告
node tools/vocab-edits/apply.mjs edits.json          # 真写
node tools/vocab-edits/check.mjs                     # 改完再扫一遍，应三项全零（非零退出码）
node --test test/vocab.test.js                       # 真表往返用例必须全绿
```
