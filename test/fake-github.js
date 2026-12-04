import { createHash } from 'node:crypto';

// 内存版假 GitHub：只实现同步用得上的那七个 git data 端点，够 sync.test.js 与 server.test.js 共用。
// hooks 是注入故障的地方——failPatch / failCreateRef 打桩 422 竞争，raceFiles 是「对手设备刚推的那份」，
// status 强制下一趟响应，onReadFiles 在「远端已读到、还没写本地」那一瞬改本机文件。
const sha1 = (text) => createHash('sha1').update(text).digest('hex');

export function fakeGitHub({ files = {}, withBranch = true, repoExists = true } = {}) {
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  const calls = [];
  const hooks = { failPatch: 0, failCreateRef: 0, raceFiles: null, status: null, onReadFiles: null };
  let branch = null;
  let n = 0;

  // 模拟「一台设备提交了一组文件」：建 blob / tree / commit，把分支指过去
  const put = (set) => {
    const tree = new Map();
    for (const [p, text] of Object.entries(set)) {
      const s = sha1(p + '\0' + text);
      blobs.set(s, text);
      tree.set(p, s);
    }
    const t = `t${++n}`;
    trees.set(t, tree);
    const c = `c${++n}`;
    commits.set(c, { tree: t, parents: branch ? [branch] : [] });
    branch = c;
    return c;
  };
  const headFiles = () => {
    const c = commits.get(branch);
    const t = c && trees.get(c.tree);
    const out = {};
    if (t) for (const [p, s] of t) out[p] = blobs.get(s);
    return out;
  };
  if (withBranch) put(files);

  const json = (status, body, headers) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...(headers || {}) } });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const m = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const p = u.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '') || '/';
    calls.push({ m, p, body });
    if (hooks.status) {
      const h = hooks.status;
      hooks.status = null;
      return json(h.status, h.body ?? {}, h.headers);
    }
    if (m === 'GET' && p === '/') return json(repoExists ? 200 : 404, {});
    if (m === 'GET' && p === '/git/ref/heads/main') {
      if (branch) return json(200, { object: { sha: branch } });
      // 真 GitHub 的口径：仓库有提交但没这个分支 → 404；仓库一次提交都没有 → 409
      return repoExists ? json(409, { message: 'Git Repository is empty.' }) : json(404, {});
    }
    if (m === 'GET' && p.startsWith('/git/commits/')) {
      const c = commits.get(p.slice('/git/commits/'.length));
      return c ? json(200, { tree: { sha: c.tree } }) : json(404, {});
    }
    if (m === 'POST' && p === '/git/blobs') {
      const s = sha1(body.content);
      blobs.set(s, body.content);
      return json(201, { sha: s });
    }
    if (m === 'POST' && p === '/git/trees') {
      const t = new Map(body.base_tree ? trees.get(body.base_tree) || [] : []);
      for (const e of body.tree) t.set(e.path, e.sha);
      const s = `t${++n}`;
      trees.set(s, t);
      return json(201, { sha: s });
    }
    if (m === 'POST' && p === '/git/commits') {
      const s = `c${++n}`;
      commits.set(s, { tree: body.tree, parents: body.parents });
      return json(201, { sha: s });
    }
    if (m === 'PATCH' && p === '/git/refs/heads/main') {
      // 分支被别处删掉时 GitHub 回 404（不是 422）：这条也当撞车，靠上层重试（D72）
      if (hooks.patchStatus) {
        const s = hooks.patchStatus;
        hooks.patchStatus = 0;
        return json(s, { message: 'Reference does not exist' });
      }
      if (hooks.failPatch > 0) {
        hooks.failPatch--;
        put(hooks.raceFiles || headFiles());
        return json(422, { message: 'Update ref is not a fast forward' });
      }
      const c = commits.get(body.sha);
      if (!c || c.parents[0] !== branch || body.force) return json(422, {});
      branch = body.sha;
      return json(200, {});
    }
    if (m === 'POST' && p === '/git/refs') {
      if (hooks.failCreateRef > 0) {
        hooks.failCreateRef--;
        put(hooks.raceFiles || {});
        return json(422, { message: 'Reference already exists' });
      }
      branch = body.sha;
      return json(201, {});
    }
    if (m === 'GET' && p.startsWith('/contents/')) {
      hooks.onReadFiles?.();
      const name = decodeURIComponent(p.slice('/contents/'.length));
      const c = commits.get(u.searchParams.get('ref'));
      const t = c && trees.get(c.tree);
      const b = t && t.get(name);
      return b
        ? json(200, { sha: b, encoding: 'base64', content: Buffer.from(blobs.get(b), 'utf8').toString('base64').replace(/(.{60})/g, '$1\n') })
        : json(404, {});
    }
    return json(404, { message: `no route ${m} ${p}` });
  };

  return { fetchImpl, calls, hooks, put, files: headFiles, get branch() { return branch; } };
}
