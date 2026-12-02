const CEFR = new Set(['A1', 'A2', 'B1', 'B2', 'C1', 'C2']);

// 输出预算一律给到上限：这些任务的输出都很短（一个档位、一句释义、一句点评），预算实际是留给
// **推理段**的——推理型模型会先想几千字，按输出长度给预算它就空手而归（空内容报 aiEmpty、
// 退避重试，一次几十秒）。给足让它自己停；上游不收这个数的，把这里往下调。
const MAX_TOKENS = 131000;
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function aiError(code, message, details) {
  const e = new Error(message);
  e.code = code;
  if (details) Object.assign(e, details);
  return e;
}

function stripFence(text) {
  const m = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  return (m ? m[1] : text).trim();
}

function balancedSlice(text, from) {
  const open = text[from];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return text.slice(from, i + 1);
    }
  }
  return null;
}

export function parseJsonTolerant(raw) {
  const text = stripFence(String(raw ?? ''));
  const starts = [text.indexOf('{'), text.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) return null;
  const from = Math.min(...starts);
  const slice = balancedSlice(text, from);
  if (!slice) return null;
  let value;
  try {
    value = JSON.parse(slice);
  } catch {
    return null;
  }
  if (Array.isArray(value) && value.length === 1 && value[0] && typeof value[0] === 'object') return value[0];
  return value;
}

export function normalizeDifficulty(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().replace(/^#/, '').toUpperCase();
  return CEFR.has(v) ? v : null;
}

const cleanField = (value) =>
  typeof value === 'string' && value.trim() !== '' && !value.includes('\n') ? value.trim() : null;

const ENTRY_RULES = [
  'You fill in one entry of a hand-maintained English-English vocabulary list: the senses a learner should know, each with an example. Write for a learner who must remember this word, not for a dictionary: fewer, broader senses are the goal.',
  'Input is {word, current, withChinese}; "current" is the entry as it stands today (null when the word is new) and may be incomplete. Work on the senses only: no levels, no reference word lists, no part-of-speech labels.',
  'Write the single definition that covers the main use of the word first, then add further senses only when the split rule below demands them: never a second sense for a near-duplicate, never drop a genuinely different sense to keep the list short. Order senses most common first, at most three in total, each with exactly definition, chinese, example. The current entry may be wordy: tighten its definitions under the same rules instead of copying their wording. Add a sense only when a learner will actually meet it in ordinary reading; a dictionary-only or specialist sense does not earn a line.',
  // 并/拆判据（D55 立、D67 重写）：只留原则 + 少量示范例子，删掉历轮攒下的逐词
  // 失败补丁（lounge/laze/lobby、pleasure/really/spread/press、dreary/come up with、
  // a blow of、fierce/harsh/indeed/lookout 那串清单）。义项去重给可操作的「造句测试」：
  // 能造出一句话让词在两可之间解释，就说明那两条是一个义项（gloomy 忧郁/悲观就是这么并）。
  'One sense is one core meaning, not one dictionary subsense. Two candidates are one sense whenever a single definition can cover both, or a learner who knows one would not be surprised by the other; two definitions that are synonyms of each other are always one sense. What the word is applied to, its collocation, transitive or intransitive use, literal or figurative use, degree, nuance and wording never separate senses — senses are kinds of meaning, not kinds of wording. The test: if you can write one sentence in which the word could mean either candidate, they are one sense; merge them and name the shared core in one simple wording, not by joining the candidates with "and" or "or". For example, "break into small pieces" is one sense whether a cookie crumbles, someone crumbles it, or an empire crumbles; the act of meeting a need and the feeling it produces are one sense, not that feeling plus a separate fulfilment. A multi-word head is defined as its own unit, never as the senses of its separate words. Apply the same test to senses already in the entry: merge near-duplicates there too.',
  'Split only for a real difference in kind: meanings that share nothing but the spelling (mole the burrowing animal, mole the chemistry unit), the same word working as another part of speech (an antique you can hold; to antique a table), or two ideas where knowing one does not give you the other (a sharp knife, a sharp mind, a sharp turn). When the word truly has such senses, list every one of them. A noun and a verb sense of the same core idea stay two senses, but each definition must name a different thing — the thing and the action — never repeat the same wording. Fewer clearly distinct senses beat a longer list of near-duplicates, and one strong sense is a perfectly good answer.',
  // 释义风格（D62 立、D67 放宽）：不强制单词——难表达、或单词同义比词头更难时，
  // 就用朴素短语；长度以「准确且好懂的前提下尽量短」为准，而不是硬压成一个词。
  'definition: English-English, at most 8 words, lowercase first letter, no trailing period, no " - " inside, exactly one meaning. The gloss must be easier than the headword: use words a learner already knows, never a rarer synonym. One simple word is best when it is clearly easier than the headword, but do not force a single word: when the meaning is hard to express in one easy word, or the only single-word synonyms are rarer than the headword, write a plain phrase instead. Keep it as short as accuracy allows — one word, or two to five plain words; six to eight only for a concrete thing or technical term with no shorter plain wording. Write the meaning, not the situation around it, and do not restate the example. A phrasal verb reads verb + particle.',
  'Give one clear wording, not a menu: never join separate descriptions or alternative synonyms with "and", "or", or commas. "and" is fine only inside one real unit (climb using your hands and feet). If several words each capture the meaning, choose the clearest one; if a single word would be harder than the headword or too narrow, write one short phrase that names the meaning directly.',
  'chinese: a Simplified Chinese gloss of 2 to 6 characters when withChinese is true, otherwise an empty string; keep the gloss the current entry already has.',
  'example: at most 14 words of everyday real context, containing an actually inflected form of the word, ending with a period, no " - " inside. The sentence must show the meaning through a situation, not restate the gloss. Use the word form people actually say; do not force a rare inflection just to satisfy the inflected-form requirement.',
  'Never change the headword, never bundle two unrelated meanings into one sense, never pass a reference level off as a definition.',
  // 收尾自检（D66 立、D67 把义项去重写成成对造句测试）：规则模型都看得懂，毛病在
  // 生成时不执行，所以给显式的检查动作而不是更多背诵材料。
  'Before you output, verify every definition and example against these rules, one by one: count the words of each definition; look for near-synonyms stacked with "and", "or", or commas; look for any word harder than the headword; for each pair of senses try to write one sentence in which the word could mean either — if you can, merge them; check that each example shows the meaning instead of restating it. Rewrite anything that fails a check, then check it again. The rules above are the standard, not suggestions.',
  'note: one short sentence in Chinese saying what you filled in or changed.',
];

export const CONTRACTS = {
  entry:
    'Output ONLY a JSON object, no prose, no code fences. Keys: senses — an array of objects with exactly definition, chinese, example — and note.',
  judge:
    'Output ONLY a JSON object with no prose and no code fences. Keys: pass, reason, suggestion. pass must be a boolean.',
  example:
    'Output ONLY a JSON object with no prose and no code fences. Keys: example. example must be one English sentence of at most 14 words and must end with a period.',
  levels:
    "Output ONLY a JSON object, no prose, no code fences. Keys: levels — one object per numbered sense, each with exactly id and level (id echoes the number; level is exactly one of A1, A2, B1, B2, C1, C2).",
  produce:
    'Output ONLY a JSON object, no prose, no code fences. Keys: results — one object per numbered item with exactly id, pass, level, reason, suggestion. id echoes the number, pass is a boolean, level is exactly 1 or 2.',
};

function entryInstructions() {
  return ENTRY_RULES.join(' ');
}

const JUDGE_RULES = [
  'You grade whether a learner has mastered one English word.',
  'pass is true only when BOTH the definition and the example are acceptable.',
  'Definition: accept any wording that hits the core sense of the word, including a broader phrasing; fail when the sense is wrong, when it is written in Chinese, or when it is only a part-of-speech label.',
  'Example: judge only whether the sentence shows that the learner knows what the word means. Ignore grammar slips, awkward phrasing, missing or wrong articles, tense and number agreement, unusual collocations, and using the word as another part of speech.',
  'When the prompt shows the sentence in which the word is being asked about, grade the definition against that use of the word.',
  'Fail an example only when the word is not actually used in it, when the sentence shows a wrong or unrelated meaning, or when the word is spelled so differently that it is no longer recognisable.',
  'reason is one short sentence explaining the verdict; suggestion is one short sentence about what to practise next.',
  'The stored definition is only a reference and may be imperfect; judge mainly from your own knowledge of the word.',
];

const CLOSED_BOOK_CODES = [
  'ok',
  'sense-off',
  'partial',
  'wrong-pos',
  'spelling',
  'word-not-used',
  'example-off',
  'unspecified',
];

const CLOSED_BOOK_RULES = [
  'This is a closed-book test: the learner must not be able to learn what the word means from your reply.',
  `reason must be exactly one of these codes and nothing else: ${CLOSED_BOOK_CODES.join(', ')}.`,
  'Use sense-off when the definition misses the sense being asked about or is not English; partial when it is on the right track but does not pin the core sense down; wrong-pos when it is only a part-of-speech label; spelling when the word form is too misspelled to recognise; word-not-used when the submitted example does not actually use the word; example-off when the submitted example shows a different or unrelated meaning; unspecified when nothing else fits.',
  'suggestion is the only free text you may write: at most two short sentences, in the language asked for, on a single line without line breaks.',
  'suggestion speaks only about the learner\'s own answer and about how to check their thinking next time: what is too broad or too narrow in what they wrote, which part of the question to re-read, which step to try again. Quote their own words when that helps.',
  'suggestion must never state, translate, paraphrase, narrow down, or hint at what the word or any of its senses means, in any language. No synonym, no collocation, no example sentence, no definition of a related word, no part-of-speech label, no Chinese gloss of the meaning.',
  'Bad suggestion: "这个词指一种小的容器". Bad suggestion: "试试「吸收」这个义项". Bad suggestion: "think of something you use when it rains". Good suggestion: "你写的范围太宽了，再想想它具体指什么". Good suggestion: "回到卡片上的例句，看这个词出现在什么场景里".',
  'Return an empty suggestion when you cannot say something useful without giving the meaning away.',
  'Also return safe: set it to false when your suggestion — or anything else in your reply — would tell the learner what the word or any of its senses means, in any language, including a Chinese translation of the meaning; set it to true when the suggestion only talks about their own answer and how to check it next time. Judge this after you have written the suggestion.',
  'reason must not restate or hint at the correct meaning either; if you are unsure which code fits, use unspecified.',
];

// 闭卷点评的机械兜底：拿模型写的话跟表内释义/中文比对，撞上就算说漏了。
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into',
  'about', 'as', 'than', 'that', 'this', 'these', 'those', 'it', 'its', 'is', 'are', 'was', 'were', 'be', 'been',
  'am', 'do', 'does', 'did', 'not', 'no', 'you', 'your', 'yours', 'i', 'my', 'me', 'we', 'our', 'he', 'she', 'they',
  'them', 'his', 'her', 'their', 'one', 'some', 'any', 'all', 'more', 'most', 'less', 'very', 'too', 'also', 'so',
  'can', 'could', 'will', 'would', 'should', 'may', 'might', 'must', 'have', 'has', 'had', 'there', 'here', 'when',
  'where', 'which', 'who', 'what', 'how', 'why', 'again', 'still', 'just', 'only', 'even', 'out', 'up', 'down',
  'off', 'over', 'under', 'then', 'now', 'word', 'words', 'sense', 'senses', 'meaning', 'means', 'definition',
  'define', 'answer', 'example', 'sentence', 'english', 'chinese', 'correct', 'wrong', 'right', 'closer', 'close',
  'think', 'try', 'write', 'wrote', 'written', 'remember', 'check', 'guess', 'good', 'better', 'bad', 'part',
  'speech', 'noun', 'verb', 'adjective', 'adverb', 'prefix', 'suffix', 'form', 'core', 'vague', 'broad',
  'narrow', 'specific', 'concrete', 'general', 'usage', 'used', 'use', 'using', 'context', 'see', 'look', 'read',
]);

const stemOf = (w) => (w.length > 3 ? w.replace(/(ies|es|s|ed|ing)$/, '') : w);

function contentWords(text) {
  const out = new Set();
  for (const raw of String(text || '').toLowerCase().split(/[^a-z']+/)) {
    const w = raw.replace(/^'+|'+$/g, '');
    if (w.length < 3 || STOP_WORDS.has(w)) continue;
    const stem = stemOf(w);
    if (stem.length >= 3 && !STOP_WORDS.has(stem)) out.add(stem);
  }
  return out;
}

function cjkRuns(text) {
  return String(text || '')
    .split(/[^\u4e00-\u9fff]+/)
    .filter((run) => run.length >= 2);
}

// 中文那边只能按字面比：表内中文是 2–6 字，整串和它的 2 字片段都算敏感词。
function cjkTerms(text) {
  const out = new Set();
  for (const run of cjkRuns(text)) {
    out.add(run);
    for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

// 说漏了没有：点评里的实词/中文片段撞上表内释义与中文就算。你自己答案里已经出现过的
// 那部分扣掉——照表内释义写对了、模型复述你的答案，不该被当成泄密。
export function leaksMeaning(note, guard, mine = '') {
  const text = String(note || '');
  if (!text.trim()) return false;
  const guarded = new Set();
  for (const def of guard?.definitions || []) for (const w of contentWords(def)) guarded.add(w);
  const mineWords = contentWords(mine);
  for (const w of guarded) if (!mineWords.has(w) && contentWords(text).has(w)) return true;

  const mineZh = String(mine || '');
  for (const zh of guard?.chinese || []) {
    for (const term of cjkTerms(zh)) {
      if (text.includes(term) && !mineZh.includes(term)) return true;
    }
  }
  return false;
}

// 说漏了再问一次时的追加要求；三轮都堵不住就只留代码。
const CLOSED_BOOK_NUDGE =
  'Your previous reply would have given the meaning away, so it was thrown away. Answer again with a suggestion that says nothing about what the word means, or with an empty suggestion.';
const CLOSED_BOOK_TRIES = 3;

function judgeInstructions(lang) {
  const feedback =
    lang === 'en'
      ? 'Write the reason and suggestion in English.'
      : 'Write the reason and suggestion in Chinese (Simplified).';
  return [...JUDGE_RULES, feedback].join(' ');
}

// 产出判定（D70 ⑤）。它与闭卷判词正好相反：那边明确写着「搭配不自然、词性误用都不算判错理由」，
// 因为判的是认不认识；这一边偏偏要抓这几样，因为判的是写不写得出来。两件事两把提示词，
// 各自一次调用，不拿一个 prompt 管两件事。
const PRODUCE_RULES = [
  'You check whether a learner can USE one English word in writing, not whether they know what it means.',
  'Each numbered item gives the word, the sense being practised, and one English sentence the learner wrote.',
  'pass is true only when that sentence would stand up in an exam essay: the word carries the sense asked about, in its right part of speech, with the collocation and the verb pattern real English uses.',
  'Fail when the word is missing or merely named; when the collocation is wrong or invented; when the part of speech or transitivity is wrong; when the sentence uses a pattern real English does not take; or when the meaning shown belongs to a different sense.',
  'Fail when the target word is spelled so differently that it is no longer recognisable. Do not fail over style, wordiness, or a point unrelated to this word.',
  'level is 2 when pass is true and 1 when it is false. Never output 3 — that grade means the learner used the word in their own writing, which only they can record.',
  'reason is one short sentence about this sentence. suggestion is at most two short sentences naming the fix: the collocation or pattern that works, plus one short example phrase. Talk about the learner\'s own sentence.',
  'Every numbered item gets exactly one result row; one bad sentence does not stop the others.',
];

function produceInstructions(lang) {
  const feedback =
    lang === 'en'
      ? 'Write the reason and suggestion in English.'
      : 'Write the reason and suggestion in Chinese (Simplified).';
  return [...PRODUCE_RULES, feedback].join(' ');
}

// 学习者写的东西一律压成单行再入 prompt：换行会让它伪造出下面那些字段，
// 而这几行前缀是模型分辨「哪句是它自己写的」的唯一线索。
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function judgePrompt({ word, userDefinition, userExample, storedDefinition, targetExample }) {
  const parts = [`word: ${word}`, `learner definition: ${oneLine(userDefinition)}`];
  if (userExample) parts.push(`learner example: ${oneLine(userExample)}`);
  if (targetExample) parts.push(`the word is being asked about as used here: ${oneLine(targetExample)}`);
  if (storedDefinition) parts.push(`stored definition (reference only): ${oneLine(storedDefinition)}`);
  return parts.join('\n');
}

const NO_EXAMPLE_NOTE =
  'No example sentence was submitted this time; grade only the definition and do not fail the answer for the missing example.';

const EXAMPLE_RULES =
  'You write one fresh example sentence for an English word in a vocabulary list. It must be natural, everyday and self-contained, must use the word in an actually inflected form, and must clearly show the given meaning.';

// 定档（任务三起是唯一的定档路径）：一次判一批，每条义项独立作答、各回一个档位。
// 参考词表给的东西一并奉上，同一条义项要跑多次取平均，所以每次都独立作答。
// 档位定义带词例锚点、参考表是强先验（D57 治单模型漂移：开 max 思考后 49% 的票一边倒
// 上抬，模糊的「advanced/formal」挡不住；B2 给出「默认档」判据、参考表从「可推翻」改成
// 「先从它出发，义项明显不同才偏离」）。
const LEVEL_RULES =
  'You assign one CEFR level to each sense of an English word, judging how early a learner meets that sense. A1/A2: concrete everyday words a beginner needs (house, quick, decide). B1: familiar school and daily topics, common abstract words (advice, improve, permission). B2: the ordinary vocabulary of news, work and stories that a well-read learner knows (ambitious, evidence, circulate). C1: less common, formal, specialist or strongly idiomatic words met mainly in serious reading (rigorous, leverage, uphold). C2: rare, literary or highly technical words (exemplar, waft). When a word could sit in B2 or C1, prefer B2 unless it is rare, formal or technical. Judge every sense on its own — one must not pull another — and give the one level you judge most likely, never a range.';
const LEVEL_BATCH_NOTE = 'Senses come numbered; return one entry per number.';
const LEVEL_REFERENCE_NOTE =
  'The "reference" line lists what published learner word lists say about this word and its derived forms: a strong prior. Start from that level and depart only when the sense asked about clearly differs from what the lists describe — a different meaning, a marked register, a specialist use.';

// 参考档位压缩成一行给模型看：来源 + 可选词性 + 档位；派生词额外标出是词形归并还是词根推测。
function referenceLine(referenceLevels) {
  const parts = [];
  for (const l of referenceLevels?.levels || []) parts.push(`${l.source}${l.pos ? ` ${l.pos}` : ''} ${l.level}`);
  for (const r of referenceLevels?.related || []) {
    parts.push(`${r.form}${r.via === 'root' ? '（词根推测）' : '（词形归并）'} ${r.level} · ${r.source}`);
  }
  if (referenceLevels?.frequencyRank) parts.push(`常用度第 ${referenceLevels.frequencyRank} 位`);
  return parts.join(' · ');
}

export function createAi({
  getDefaultModel = () => undefined,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 90_000,
  retries = 2,
  backoff = [1000, 3000],
  getPrompts = () => ({}),
  getEndpoints = () => ({}),
} = {}) {
  // 用量累计（D37）：进程起来之后所有调用的总和，前端拿两次读数相减就是这一轮的。
  // 失败的那次也计一次 calls（它的输入是实打实发出去的），token 数按上游报的加。
  const usage = { calls: 0, prompt: 0, completion: 0, reasoning: 0 };

  const system = (key, fallback) => {
    const custom = getPrompts()?.[key];
    return typeof custom === 'string' && custom.trim() ? custom.trim() : fallback;
  };

  const normalizeBase = (base) =>
    String(base || '')
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/i, '');

  const targetFor = (model) => {
    const name = model || getDefaultModel();
    if (!name) throw aiError('aiConfig', '未设置默认模型：请在设置页选择或添加一个模型');
    const hit = (getEndpoints() || {})[name];
    if (!hit) throw aiError('aiConfig', `模型 ${name} 没有配置接入点：请在设置页添加它的接入点与密钥名`);
    const base = normalizeBase(hit.baseUrl);
    if (!base || !hit.apiKey) throw aiError('aiConfig', `模型 ${name} 缺少接入点或密钥（密钥请在 .env 里用 VOCAB_KEY_名字=… 配置）`);
    return { base, key: hit.apiKey, extra: hit.extra, name };
  };

  async function once(messages, { maxTokens, signal }, target) {
    // 不带 temperature：推理型模型不认这个参数，发过去也是被忽略。
    // 默认不带任何思考参数（D55 把 D39/D40 的全局禁用撤了）：想不想、想多狠，
    // 由各模型自己的 extra 说了算——deepseek `reasoning_effort: "max"`（thinking 省略时
    // 模式跟随它）、qwen `reasoning_effort: "xhigh"`、智谱 `reasoning_effort: "max"`
    // （5.3 强制思考、收不下 thinking 字段，别再给它发）。三家都实测过，推理 token
    // 都真的回来了。extra 里写 `null` 仍是「这个模型别带这个字段」的逃生口。
    const body = { model: target.name, messages };
    if (maxTokens) body.max_tokens = maxTokens;
    // extra 里显式写 null 就是「这个模型别带这个字段」：会拒绝未知参数的端点就靠它。
    for (const [k, v] of Object.entries(target.extra || {})) {
      if (v === null) delete body[k];
      else body[k] = v;
    }
    // 两个信号并一个：超时照旧（默认 90 秒），调用方一终止也跟着停。
    const timeout = AbortSignal.timeout(timeoutMs);

    let res;
    try {
      res = await fetchImpl(`${target.base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${target.key}` },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (e) {
      // 调用方终止（界面上的「终止」把连接关了）：这是我们要的结果，不是上游故障，
      // 单独标出来让 chat 别去重试，也别报成一个假的 502。
      if (signal?.aborted) throw aiError('aiAborted', '已终止');
      throw e;
    }

    const raw = await res.text();
    if (!res.ok) {
      throw aiError('aiHttp', `上游返回 ${res.status}`, { status: res.status, body: raw.slice(0, 500) });
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw aiError('aiShape', `上游返回不是 JSON：${raw.slice(0, 200)}`);
    }
    // 记账：一次批量要跑几千次调用，花了多少得看得见（输入 / 输出 / 其中推理）。
    usage.calls += 1;
    const u = data?.usage;
    if (u) {
      usage.prompt += u.prompt_tokens || 0;
      usage.completion += u.completion_tokens || 0;
      usage.reasoning += u.completion_tokens_details?.reasoning_tokens || 0;
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw aiError('aiShape', '上游响应里没有 message.content');
    // 空内容多半是上游一次坏生成（推理段吃光预算、网关抽风），也可能是模型在「想」而不是在答。
    // 这里单独认出来，交给 chat() 的去重试分支；当成解析失败抛出去就白丢一次重试机会。
    if (!content.trim()) {
      const choice = data.choices[0] || {};
      const message = choice.message || {};
      throw aiError(
        'aiEmpty',
        `上游返回了空内容（finish_reason=${choice.finish_reason ?? '?'}，推理段 ${String(message.reasoning_content || '').length} 字，用量 ${JSON.stringify(data.usage ?? {})}）`,
      );
    }
    return content;
  }

  async function chat(messages, { model, maxTokens, signal } = {}) {
    const target = targetFor(model);
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(messages, { maxTokens, signal }, target);
      } catch (e) {
        // 被终止的就别再来一轮：退避等待只会让「终止」按下去之后还拖着。
        if (e.code === 'aiAborted') throw e;
        const retryable = e.code === 'aiHttp' ? RETRYABLE_STATUS.has(e.status) : e.code !== 'aiShape';
        if (retryable && attempt < retries) {
          await sleep(backoff[Math.min(attempt, backoff.length - 1)]);
          continue;
        }
        throw e;
      }
    }
  }

  // 要一份 JSON：容错解析接不住的就再要一次（一次坏生成不值得记成判定失败），
  // 顺手把原始内容打到服务窗口，免得下次又只能看到一个截断的报错。
  async function askJson(messages, opts) {
    const first = await chat(messages, opts);
    const obj = parseJsonTolerant(first);
    if (obj !== null) return { obj, content: first };
    console.error(`[ai] 模型没吐出可解析的 JSON，再要一次：${String(first).slice(0, 300)}`);
    const second = await chat(messages, opts);
    return { obj: parseJsonTolerant(second), content: second };
  }

  async function judgeEntry({ word, userDefinition, userExample, storedDefinition, targetExample }, { model, lang, closedBook, guard } = {}) {
    const example = typeof userExample === 'string' ? userExample.trim() : '';
    const parts = [system('judge', judgeInstructions(lang))];
    if (!example) parts.push(NO_EXAMPLE_NOTE);
    if (closedBook) parts.push(CLOSED_BOOK_RULES.join(' '));
    parts.push(CONTRACTS.judge);

    const asked = judgePrompt({
      word,
      userDefinition,
      userExample: example,
      // 闭卷不把表内释义发给模型；它只作为本地兜底比对的敏感词。
      storedDefinition: closedBook ? '' : storedDefinition,
      targetExample,
    });

    // 逐轮问：模型写的点评只要撞上表内释义或中文，就当作说漏了，追加要求再问一次；
    // 问满三轮还漏就把点评丢掉，只留代码（代码本身永远不会泄密）。
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    let last = null;
    for (let round = 0; round < (closedBook ? CLOSED_BOOK_TRIES : 1); round += 1) {
      const messages = [
        { role: 'system', content: parts.join(' ') },
        { role: 'user', content: round ? `${asked}\n${CLOSED_BOOK_NUDGE}` : asked },
      ];
      const { obj, content } = await askJson(messages, { model, maxTokens: MAX_TOKENS });
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw aiError('aiJson', `模型没有返回可用 JSON：${String(content).slice(0, 200)}`);
      }
      const raw = obj.pass;
      const pass = raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null;
      if (pass === null) throw aiError('aiField', `模型没有给出可用的 pass：${JSON.stringify(obj).slice(0, 200)}`);

      if (!closedBook) return { pass, reason: text(obj.reason), suggestion: text(obj.suggestion) };

      const code = text(obj.reason);
      const said = text(obj.suggestion);
      // 两道闸：模型自己判的 safe（能挡住机械比不出来的中文意译），以及服务端拿表内释义与
      // 中文做的机械比对（模型嘴上说安全、手里抄了释义时兜底）。
      const selfReported = obj.safe === false || obj.safe === 'false';
      const bad = leaksMeaning(said, guard, userDefinition);
      const suggestion = said && !selfReported && !bad ? said : '';
      last = { pass, reason: CLOSED_BOOK_CODES.includes(code) ? code : 'unspecified', suggestion };
      // 没说、或说了但安全：收工。说了但漏了：换一轮再问。
      if (suggestion || !said) return last;
      console.warn(`[ai] 闭卷点评疑似透露词义（${selfReported ? '模型自报' : '命中表内释义'}），重问（第 ${round + 1}/${CLOSED_BOOK_TRIES} 次）：${said.slice(0, 120)}`);
    }
    return last;
  }

  async function testTarget(target = {}) {
    const name = target.model || getDefaultModel();
    if (!name) throw aiError('aiConfig', '未设置默认模型：请在设置页选择或添加一个模型');
    const base = normalizeBase(target.baseUrl);
    const key = target.apiKey;
    if (!base || !key) throw aiError('aiConfig', `模型 ${name} 缺少接入点或密钥（密钥请在 .env 里用 VOCAB_KEY_名字=… 配置）`);
    const startedAt = Date.now();
    await once(
      [{ role: 'user', content: 'Reply with the single word OK' }],
      { model: name, maxTokens: MAX_TOKENS },
      { base, key, extra: target.extra, name },
    );
    return { ok: true, model: name, baseUrl: base, latencyMs: Date.now() - startedAt };
  }

  async function exampleEntry(word, definition, { model } = {}) {
    const { obj, content } = await askJson(
      [
        { role: 'system', content: `${EXAMPLE_RULES} ${CONTRACTS.example}` },
        { role: 'user', content: `word: ${word}\nmeaning: ${typeof definition === 'string' ? definition.trim() : ''}` },
      ],
      { model, maxTokens: MAX_TOKENS },
    );
    const raw = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj.example : null;
    const example = cleanField(typeof raw === 'string' ? raw : '');
    if (!example) throw aiError('aiField', `模型没有给出可用例句：${String(content).slice(0, 200)}`);
    return { example };
  }

  // 定档：一次判一批义项（任务三起是唯一的定档路径）。几条摆在一起，固定那份规则与说明
  // 只摊一次——原来逐条问，每条都要把它重发一遍，这就是它贵的原因。编号从 1 开始、原样回显；
  // 认不出的编号、缺的、报了非法档位的都算空票，由调用方按有效票处理。
  async function levelVoteBatch(items, { model, signal } = {}) {
    const ask = (item, i) =>
      [
        `${i + 1}. word: ${item.word}`,
        `   sense: ${typeof item.definition === 'string' ? item.definition.trim() : ''}`,
        item.example ? `   example: ${String(item.example).trim()}` : null,
        `   reference: ${referenceLine(item.referenceLevels) || 'none, the published lists do not cover this word'}`,
      ]
        .filter(Boolean)
        .join('\n');
    const { obj } = await askJson(
      [
        { role: 'system', content: `${LEVEL_RULES} ${LEVEL_BATCH_NOTE} ${LEVEL_REFERENCE_NOTE} ${CONTRACTS.levels}` },
        { role: 'user', content: items.map(ask).join('\n') },
      ],
      { model, maxTokens: MAX_TOKENS, signal },
    );
    const got = new Map();
    const rows = obj && typeof obj === 'object' && Array.isArray(obj.levels) ? obj.levels : [];
    for (const row of rows) {
      const id = Number(row && row.id);
      if (!Number.isInteger(id) || id < 1 || id > items.length || got.has(id - 1)) continue;
      got.set(id - 1, normalizeDifficulty(row.level));
    }
    return { levels: items.map((_, i) => (got.has(i) ? got.get(i) : null)) };
  }

  // 产出判定：一次一批（周末 6 个词一趟问完，沿用 D37 的「一次一批 + 按编号回显」）。
  // 编号丢了的那条返回 null，由调用方重新进队列跟着下一批，不当成判错。
  async function produceEntry(items, { model, lang = 'zh', signal } = {}) {
    const rows = (Array.isArray(items) ? items : []).filter(
      (it) => it && typeof it.word === 'string' && it.word.trim() && typeof it.sentence === 'string' && it.sentence.trim(),
    );
    if (!rows.length) throw aiError('aiField', '没有可判的产出条目');
    const ask = (item, i) =>
      [
        `${i + 1}. word: ${item.word.trim()}`,
        `   sense: ${oneLine(typeof item.definition === 'string' ? item.definition : '')}`,
        item.example ? `   reference sentence: ${oneLine(String(item.example))}` : null,
        `   learner sentence: ${oneLine(String(item.sentence))}`,
      ]
        .filter(Boolean)
        .join('\n');
    const { obj, content } = await askJson(
      [
        { role: 'system', content: `${system('produce', produceInstructions(lang))} ${CONTRACTS.produce}` },
        { role: 'user', content: rows.map(ask).join('\n') },
      ],
      { model, maxTokens: MAX_TOKENS, signal },
    );
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    const got = new Map();
    const list = obj && typeof obj === 'object' && Array.isArray(obj.results) ? obj.results : [];
    for (const row of list) {
      const id = Number(row && row.id);
      if (!Number.isInteger(id) || id < 1 || id > rows.length || got.has(id)) continue;
      const ok = row.pass === true || row.pass === 'true';
      // 工具只能判到 2；3 档是「用进过自己的作文」，只能由人点。
      const level = ok ? 2 : 1;
      got.set(id, { pass: ok, level, reason: text(row.reason), suggestion: text(row.suggestion) });
    }
    if (!got.size) throw aiError('aiJson', `模型没有返回可用的判定：${String(content).slice(0, 200)}`);
    return { results: rows.map((r, i) => (got.get(i + 1) ? { word: r.word, sense: r.sense, ...got.get(i + 1) } : null)) };
  }

  async function sensesEntry({ word, current = null, withChinese = false }, { model, signal } = {}) {
    const keepChinese = Boolean(current && ((current.senses || []).some((s2) => s2.chinese) || current.headChinese));
    const wantChinese = withChinese === true || keepChinese;
    let { obj, content } = await askJson(
      [
        { role: 'system', content: `${system('entry', entryInstructions())} ${CONTRACTS.entry}` },
        { role: 'user', content: JSON.stringify({ word, current, withChinese: wantChinese }) },
      ],
      { model, maxTokens: MAX_TOKENS, signal },
    );
    if (Array.isArray(obj)) obj = { senses: obj };
    if (obj && typeof obj === 'object' && obj.senses && !Array.isArray(obj.senses) && typeof obj.senses === 'object') {
      obj = { ...obj, senses: [obj.senses] };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw aiError('aiJson', `模型没有返回可用 JSON：${String(content).slice(0, 200)}`);
    }
    const rows = Array.isArray(obj.senses) ? obj.senses : [];
    const usable = [];
    for (const row of rows) {
      const definition = cleanField(row?.definition);
      const example = cleanField(row?.example);
      // 档位不在这里定：模型被明确要求不输出档位，档位随后由三票定。
      // 「 - 」是行格式的分隔符，释义与例句里出现都会把那一行拆错，两条都挡住。
      if (!definition || !example || definition.includes(' - ') || example.includes(' - ')) continue;
      const chinese = wantChinese ? (typeof row.chinese === 'string' ? row.chinese.trim() : '') : '';
      usable.push({ level: null, definition, chinese, example });
    }
    const senses = usable.slice(0, 3);
    if (!senses.length) {
      throw aiError('aiField', `模型没有给出可用的义项：${JSON.stringify(obj).slice(0, 200)}`);
    }
    const note = typeof obj.note === 'string' ? obj.note.trim() : '';
    return { word, senses, note };
  }

  return {
    chat,
    sensesEntry,
    judgeEntry,
    exampleEntry,
    levelVoteBatch,
    produceEntry,
    testTarget,
    usage: () => ({ ...usage }),
  };
}
