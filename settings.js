export const DEFAULTS = {
  vocabFile: null,
  model: null,
  extraModels: [],
  lang: 'zh',
  theme: 'auto',
  port: 5317,
  lanAccess: false,
  prompts: { entry: null, judge: null, produce: null },
  // 双端同步（D68）：远端是一个 GitHub 仓库，只放词表、复习日志与产出清单三个文件。repo 形如 owner/name，
  // keyName 指向一把有该仓库 Contents 读写权限的密钥（桌面写在 .env，手机在设置页里加）。
  sync: { enabled: false, repo: '', branch: 'main', keyName: '' },
};

const THEMES = new Set(['auto', 'light', 'dark']);
const LANGS = new Set(['zh', 'en']);
const PROMPT_KEYS = ['entry', 'judge', 'produce'];
const PROMPT_MAX = 4000;
// 监听端口的合法区间：设置页的数字框、启动块的读回、移动版的兜底都按这一处判。
const PORT_RANGE = [1024, 65535];
const REPO_SHAPE = /^[\w.-]+\/[\w.-]+$/;
const BRANCH_SHAPE = /^[\w./-]+$/;

// 把任意来源的端口值收成能用的整数：不是合法端口就回默认值（设置页交来的数字串也走这里）。
export function resolvePort(value, fallback = DEFAULTS.port) {
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isInteger(n) && n >= PORT_RANGE[0] && n <= PORT_RANGE[1] ? n : fallback;
}

const bad = (message) => ({ error: { code: 'badSettings', message } });
const cloneDefaults = () => structuredClone(DEFAULTS);

function normalizePrompt(value, label) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > PROMPT_MAX) throw new Error(`${label} 超过 ${PROMPT_MAX} 字符`);
  return trimmed;
}

function normalizeModel(entry, keyNames) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('extraModels 只能包含对象');
  const raw = entry;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) throw new Error('模型名不能为空');

  if (typeof raw.baseUrl !== 'string' || !/^https?:\/\/\S+$/.test(raw.baseUrl.trim())) {
    throw new Error(`${name} 的接入点必须是 http(s) 地址`);
  }
  const baseUrl = raw.baseUrl.trim().replace(/\/+$/, '');

  if (typeof raw.keyName !== 'string' || !raw.keyName.trim()) throw new Error(`${name} 的密钥名不能为空`);
  const keyName = raw.keyName.trim();
  if (keyNames && !keyNames.includes(keyName)) {
    throw new Error(`没有名为 ${keyName} 的密钥（桌面版写在 .env，手机在设置页的密钥管理里加）`);
  }

  let extra;
  if (raw.extra !== undefined && raw.extra !== null) {
    if (!raw.extra || typeof raw.extra !== 'object' || Array.isArray(raw.extra)) {
      throw new Error(`${name} 的附加参数必须是 JSON 对象`);
    }
    let text;
    try {
      text = JSON.stringify(raw.extra);
    } catch {
      throw new Error(`${name} 的附加参数无法序列化`);
    }
    if (text.length > 2000) throw new Error(`${name} 的附加参数过长`);
    extra = JSON.parse(text);
  }

  return { name, baseUrl, keyName, ...(extra ? { extra } : {}) };
}

function mergeSettings(current, patch, { keyNames } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return bad('设置必须是对象');
  const next = structuredClone(current);
  // 移动版里密钥可以在运行期添加（/api/keys），keyNames 允许传取值函数，每次校验现取现用。
  const names = typeof keyNames === 'function' ? keyNames() : keyNames;

  try {
    if ('vocabFile' in patch) {
      const v = patch.vocabFile;
      // undefined = 没给，不动；null = 显式清空（读一份「还没设置」的设置文件时也是它）；
      // 给了字符串就必须非空白，空串一律驳回（设置页那条是必填）。
      if (v === null) next.vocabFile = null;
      else if (v !== undefined) {
        if (typeof v !== 'string' || !v.trim()) throw new Error('词表路径不能为空');
        next.vocabFile = v.trim();
      }
    }
    if ('model' in patch) {
      const m = patch.model;
      if (m !== null && (typeof m !== 'string' || !m.trim())) throw new Error('model 必须是非空字符串或 null');
      next.model = m === null ? null : m.trim();
    }
    if ('extraModels' in patch) {
      if (!Array.isArray(patch.extraModels)) throw new Error('extraModels 必须是数组');
      const list = [];
      for (const entry of patch.extraModels) {
        const model = normalizeModel(entry, names);
        if (!list.some((m) => m.name === model.name)) list.push(model);
      }
      next.extraModels = list;
    }
    if ('lang' in patch) {
      if (!LANGS.has(patch.lang)) throw new Error('lang 只能是 zh 或 en');
      next.lang = patch.lang;
    }
    if ('theme' in patch) {
      if (!THEMES.has(patch.theme)) throw new Error('theme 只能是 auto、light 或 dark');
      next.theme = patch.theme;
    }
    // 端口与访问范围（D44）：保存后要重启服务才生效，所以这里只管存得对。
    // 设置页的数字框交来的是字符串，数字串也收（同一套判据在 resolvePort 里）。
    if ('port' in patch) {
      const n = resolvePort(patch.port, null);
      if (n === null) throw new Error(`port 必须是 ${PORT_RANGE[0]}–${PORT_RANGE[1]} 之间的整数`);
      next.port = n;
    }
    if ('lanAccess' in patch) {
      if (typeof patch.lanAccess !== 'boolean') throw new Error('lanAccess 必须是布尔值');
      next.lanAccess = patch.lanAccess;
    }
    if ('prompts' in patch) {
      const p = patch.prompts;
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('prompts 必须是对象');
      for (const key of PROMPT_KEYS) {
        const value = normalizePrompt(p[key], `prompts.${key}`);
        if (value !== undefined) next.prompts[key] = value;
      }
    }
    if ('sync' in patch) {
      const s = patch.sync;
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('sync 必须是对象');
      const out = { ...next.sync };
      if ('enabled' in s) {
        if (typeof s.enabled !== 'boolean') throw new Error('sync.enabled 必须是布尔值');
        out.enabled = s.enabled;
      }
      if ('repo' in s) {
        if (typeof s.repo !== 'string') throw new Error('sync.repo 必须是字符串');
        const v = s.repo.trim();
        if (v && !REPO_SHAPE.test(v)) throw new Error('同步仓库要写成 owner/name 这种形式');
        out.repo = v;
      }
      if ('branch' in s) {
        if (typeof s.branch !== 'string') throw new Error('sync.branch 必须是字符串');
        const v = s.branch.trim();
        if (v && !BRANCH_SHAPE.test(v)) throw new Error('分支名只能是字母、数字与 . / - _');
        out.branch = v || DEFAULTS.sync.branch;
      }
      if ('keyName' in s) {
        if (typeof s.keyName !== 'string') throw new Error('sync.keyName 必须是字符串');
        const v = s.keyName.trim();
        if (v && names && !names.includes(v)) {
          throw new Error(`没有名为 ${v} 的密钥（桌面版写在 .env，手机在设置页的密钥管理里加）`);
        }
        out.keyName = v;
      }
      next.sync = out;
    }
    // 打开同步却填了一把不存在的钥匙，跑起来只会一直失败，所以在保存时就拦住。
    if (next.sync.enabled && (!next.sync.repo || !next.sync.keyName)) {
      throw new Error('打开同步要先填仓库（owner/name）并选一把密钥');
    }
  } catch (e) {
    return bad(e.message);
  }

  return { settings: next };
}

export function modelEndpoints({ settings, keys = {} }) {
  const out = {};
  for (const model of settings.extraModels || []) {
    out[model.name] = {
      baseUrl: model.baseUrl,
      apiKey: keys[model.keyName] || '',
      ...(model.extra ? { extra: model.extra } : {}),
    };
  }
  return out;
}

export function createSettings({ stateFile, keyNames }) {
  const options = { keyNames };
  const get = () => {
    let raw;
    try {
      raw = stateFile.read();
    } catch (e) {
      return { settings: cloneDefaults(), error: { code: 'settingsUnreadable', message: e.message } };
    }
    if (raw === null) return { settings: cloneDefaults(), error: null };

    const merged = mergeSettings(cloneDefaults(), raw, options);
    if (merged.error) {
      return { settings: cloneDefaults(), error: { code: 'settingsUnreadable', message: merged.error.message } };
    }
    return { settings: merged.settings, error: null };
  };

  const patch = (changes) => {
    const out = mergeSettings(get().settings, changes, options);
    if (out.error) return out;
    stateFile.write(out.settings);
    return { settings: out.settings, error: null };
  };

  return { get, patch };
}
