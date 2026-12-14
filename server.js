'use strict';
/**
 * 大学生智能日程助手 —— 社交后端
 * 零依赖：只用 Node 内置模块（http / fs / path / crypto / os）
 * 实时推送：Server-Sent Events（SSE），不需要 WebSocket 库
 *
 * 启动：node server.js            （默认 http://127.0.0.1:8788）
 *      PORT=9000 node server.js   （换端口）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = __dirname;
const DATA_FILE = path.join(ROOT, 'data.json');
const PORT = Number(process.env.PORT || 8788);
const DATABASE_URL = process.env.DATABASE_URL || '';   // 云上部署时用 Postgres 存储
const MAX_BODY = 12 * 1024 * 1024;   // 单次请求上限 12MB（图片/文件走 base64）
const MAX_MSG = 3000;                // 最多保留多少条消息

/* ============================ 数据层 ============================ */

const EMPTY = () => ({ users: [], tokens: [], friends: [], requests: [], groups: [], messages: [] });

let db = loadDb();
let pool = null;            // 有 DATABASE_URL 时才启用
const aiHits = new Map();   // AI 代理防刷：uid -> { count, resetAt }

function normalize(d) {
  const out = EMPTY();
  if (d && typeof d === 'object') {
    for (const k of Object.keys(out)) if (Array.isArray(d[k])) out[k] = d[k];
  }
  return out;
}

function loadDb() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return normalize(JSON.parse(raw));
  } catch (e) {
    if (fs.existsSync(DATA_FILE)) {
      const bak = DATA_FILE + '.broken-' + Date.now();
      try { fs.renameSync(DATA_FILE, bak); console.warn('⚠ data.json 损坏，已备份为 ' + path.basename(bak)); } catch (_) { }
    }
    return EMPTY();
  }
}

/**
 * 存储后端：
 *   本地           → data.json 文件
 *   DATABASE_URL   → Postgres 里的一张表（app_state），整份数据 JSON 存在一行里
 */
async function initStore() {
  if (!DATABASE_URL) return;
  try {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: DATABASE_URL, max: 3 });
    await pool.query('CREATE TABLE IF NOT EXISTS app_state (id INT PRIMARY KEY, data TEXT NOT NULL)');
    const r = await pool.query('SELECT data FROM app_state WHERE id = 1');
    if (r.rows[0] && r.rows[0].data) db = normalize(JSON.parse(r.rows[0].data));
    console.log('  ✔ 数据存储：Postgres（重启不丢数据）');
  } catch (e) {
    console.error('  ✗ 数据库连接失败，退回内存模式（重启会丢数据）：' + e.message);
    pool = null;
  }
}

let saveTimer = null;
function save() {
  if (pool) { pgSave(); return; }
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = DATA_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(db), 'utf8');
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) {
      console.error('✗ 保存 data.json 失败：', e.message);
    }
  }, 200);
}

// 写库：合并短时间内的多次改动，并且串行写，避免并发互相覆盖
let pgTimer = null, pgWriting = false, pgDirty = false;
function pgSave() {
  pgDirty = true;
  if (pgWriting || pgTimer) return;
  pgTimer = setTimeout(async () => {
    pgTimer = null;
    if (!pgDirty || !pool) return;
    pgDirty = false;
    pgWriting = true;
    try {
      await pool.query(
        'INSERT INTO app_state (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data',
        [JSON.stringify(db)]
      );
    } catch (e) {
      console.error('✗ 写入数据库失败：', e.message);
      pgDirty = true;
    } finally {
      pgWriting = false;
      if (pgDirty) pgSave();
    }
  }, 300);
}

/* ============================ 工具函数 ============================ */

const nuid = () => crypto.randomUUID();

function hashPass(pass, salt) {
  return crypto.createHash('sha256').update(salt + '::' + pass).digest('hex');
}

function findUser(pred) { return db.users.find(pred); }
function userById(id) { return db.users.find(u => u.id === id); }
function userByName(name) {
  const n = String(name || '').trim().toLowerCase();
  return db.users.find(u => u.name.toLowerCase() === n);
}

/** 对外暴露的用户信息（绝不含密码） */
function pub(u) {
  return u ? { id: u.id, name: u.name, emoji: u.emoji || '🙂', createdAt: u.createdAt } : null;
}

function areFriends(a, b) {
  return db.friends.some(f => (f.a === a && f.b === b) || (f.a === b && f.b === a));
}

function dmConv(a, b) {
  return 'dm:' + [a, b].sort().join('|');
}

function groupById(id) { return db.groups.find(g => g.id === id); }

/** 会话参与者；非法会话返回 null */
function membersOf(conv) {
  if (conv.startsWith('dm:')) return conv.slice(3).split('|');
  if (conv.startsWith('g:')) {
    const g = groupById(conv.slice(2));
    return g ? g.members.slice() : null;
  }
  return null;
}

function canAccess(uid, conv) {
  const m = membersOf(conv);
  return !!(m && m.includes(uid));
}

function friendIdsOf(uid) {
  return db.friends
    .filter(f => f.a === uid || f.b === uid)
    .map(f => (f.a === uid ? f.b : f.a))
    .filter(id => userById(id));
}

/* ============================ HTTP 小工具 ============================ */

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

const ok = (res, obj) => sendJSON(res, 200, Object.assign({ ok: true }, obj));
const fail = (res, code, msg) => sendJSON(res, code, { ok: false, error: msg });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('内容太大了（上限 12MB）')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('请求格式不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/* ============================ 登录态 ============================ */

const TOKEN_TTL = 1000 * 60 * 60 * 24 * 30; // 30 天

function issueToken(uid) {
  const token = crypto.randomBytes(24).toString('hex');
  db.tokens.push({ token, uid, at: Date.now() });
  // 顺手清理过期 token
  const now = Date.now();
  db.tokens = db.tokens.filter(t => now - t.at < TOKEN_TTL);
  save();
  return token;
}

function authOf(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  let token = m ? m[1] : '';
  if (!token) {
    const u = new URL(req.url, 'http://x');
    token = u.searchParams.get('token') || '';
  }
  if (!token) return null;
  const rec = db.tokens.find(t => t.token === token);
  if (!rec) return null;
  if (Date.now() - rec.at > TOKEN_TTL) return null;
  const user = userById(rec.uid);
  return user ? { token, user } : null;
}

/* ============================ 实时推送（SSE） ============================ */

const clients = new Map(); // uid -> Set<res>

function sseWrite(res, event, data) {
  try {
    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  } catch (_) { /* 连接已断开，交给 close 事件清理 */ }
}

function pushTo(uids, event, data) {
  const sent = new Set();
  for (const uid of uids) {
    if (!uid || sent.has(uid)) continue;
    sent.add(uid);
    const set = clients.get(uid);
    if (!set) continue;
    for (const res of set) sseWrite(res, event, data);
  }
}

const isOnline = uid => clients.has(uid) && clients.get(uid).size > 0;

function onlineList() {
  return Array.from(clients.keys()).filter(isOnline);
}

/* ============================ 静态文件 ============================ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8'
};

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.replace(/^\/+/, ''));
  const abs = path.resolve(ROOT, rel);
  // 防目录穿越
  if (!abs.startsWith(path.resolve(ROOT) + path.sep) && abs !== path.resolve(ROOT, 'index.html')) {
    return fail(res, 403, 'forbidden');
  }
  const ext = path.extname(abs).toLowerCase();
  if (!MIME[ext]) return fail(res, 404, 'not found');
  fs.readFile(abs, (err, buf) => {
    if (err) return fail(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

/* ============================ 路由 ============================ */

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const method = req.method.toUpperCase();

  if (!p.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'HEAD') return fail(res, 405, 'method not allowed');
    return serveStatic(res, p);
  }

  let body = {};
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    try { body = await readBody(req); }
    catch (e) { return fail(res, 400, e.message); }
  }

  try {
    return await route(req, res, method, p, u, body);
  } catch (e) {
    console.error('✗ 接口异常', p, e);
    if (!res.headersSent) return fail(res, 500, '服务器内部错误：' + e.message);
    res.end();
  }
});

async function route(req, res, method, p, url, body) {
  /* ---------- 公开接口 ---------- */

  if (method === 'POST' && p === '/api/register') {
    const name = String(body.name || '').trim();
    const pass = String(body.pass || '');
    if (name.length < 2 || name.length > 16) return fail(res, 400, '昵称请填 2-16 个字符');
    if (pass.length < 6) return fail(res, 400, '密码至少 6 位');
    if (/[\s<>"']/.test(name)) return fail(res, 400, '昵称不能包含空格、引号或尖括号');
    if (userByName(name)) return fail(res, 409, '这个昵称已经被占用了，换一个吧');
    const salt = crypto.randomBytes(8).toString('hex');
    const user = {
      id: nuid(), name, salt,
      pass: hashPass(pass, salt),
      emoji: body.emoji || '🙂',
      createdAt: Date.now()
    };
    db.users.push(user);
    const token = issueToken(user.id);
    save();
    return ok(res, { token, user: pub(user) });
  }

  if (method === 'POST' && p === '/api/login') {
    const name = String(body.name || '').trim();
    const pass = String(body.pass || '');
    const user = userByName(name);
    if (!user) return fail(res, 401, '昵称不存在，先去注册吧');
    if (user.pass !== hashPass(pass, user.salt)) return fail(res, 401, '密码不对');
    const token = issueToken(user.id);
    return ok(res, { token, user: pub(user) });
  }

  /* ---------- AI 代理（密钥只存在服务器环境变量里，不下发给前台） ---------- */
  if (method === 'POST' && p === '/api/ai') {
    const key = process.env.DEEPSEEK_API_KEY || '';
    if (!key) return fail(res, 503, 'AI 未配置：服务器没有设置 DEEPSEEK_API_KEY');
    const aiAuth = authOf(req);
    if (!aiAuth) return fail(res, 401, 'AI 解析需要先登录：请到「社交」页注册/登录后再试');

    // 简单的防刷：每个账号 5 分钟内最多 30 次
    const uid = aiAuth.user.id;
    const now = Date.now();
    let hit = aiHits.get(uid);
    if (!hit || now > hit.resetAt) { hit = { count: 0, resetAt: now + 5 * 60 * 1000 }; aiHits.set(uid, hit); }
    if (++hit.count > 30) return fail(res, 429, 'AI 调用太频繁了，稍后再试');

    const prompt = String((body && body.prompt) || '').slice(0, 8000);
    if (!prompt.trim()) return fail(res, 400, '缺少 prompt');

    let r;
    try {
      r = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
        body: JSON.stringify({
          model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1
        })
      });
    } catch (e) {
      return fail(res, 502, '连不上 DeepSeek：' + e.message);
    }
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.choices || !data.choices[0]) {
      const msg = (data && data.error && data.error.message) || ('HTTP ' + r.status);
      return fail(res, 502, 'DeepSeek 调用失败：' + msg);
    }
    return ok(res, { content: data.choices[0].message.content });
  }

  /* ---------- 以下都需要登录 ---------- */

  const auth = authOf(req);
  if (!auth) return fail(res, 401, '请先登录');
  const me = auth.user;

  /* 撤回登录 */
  if (method === 'POST' && p === '/api/logout') {
    db.tokens = db.tokens.filter(t => t.token !== auth.token);
    save();
    return ok(res, {});
  }

  /* 一次性拉取全部基础数据 */
  if (method === 'GET' && p === '/api/bootstrap') {
    return ok(res, {
      user: pub(me),
      friends: friendIdsOf(me.id).map(id => pub(userById(id))),
      groups: db.groups.filter(g => g.members.includes(me.id)).map(gview),
      requests: db.requests.filter(r => r.to === me.id || r.from === me.id).map(rview),
      online: onlineList()
    });
  }

  /* 改昵称头像 */
  if (method === 'PUT' && p === '/api/profile') {
    if (body.emoji) me.emoji = String(body.emoji).slice(0, 8);
    if (body.name) {
      const name = String(body.name).trim();
      if (name.length < 2 || name.length > 16) return fail(res, 400, '昵称请填 2-16 个字符');
      const other = userByName(name);
      if (other && other.id !== me.id) return fail(res, 409, '这个昵称已经被占用了');
      me.name = name;
    }
    save();
    return ok(res, { user: pub(me) });
  }

  /* 搜索用户（加好友用） */
  if (method === 'GET' && p === '/api/search') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    if (!q) return ok(res, { users: [] });
    const users = db.users
      .filter(u => u.id !== me.id && u.name.toLowerCase().includes(q))
      .slice(0, 12)
      .map(u => Object.assign(pub(u), {
        friend: areFriends(me.id, u.id),
        pending: db.requests.some(r => r.from === me.id && r.to === u.id)
      }));
    return ok(res, { users });
  }

  /* 发起好友申请 */
  if (method === 'POST' && p === '/api/friends/request') {
    const target = body.name ? userByName(body.name) : userById(body.id);
    if (!target) return fail(res, 404, '找不到这个用户');
    if (target.id === me.id) return fail(res, 400, '不能加自己为好友');
    if (areFriends(me.id, target.id)) return fail(res, 409, '你们已经是好友了');
    const exists = db.requests.find(r => r.from === me.id && r.to === target.id);
    if (exists) return fail(res, 409, '已经发过申请了，等对方同意吧');
    // 如果对方已经申请过我，直接互加
    const reverse = db.requests.find(r => r.from === target.id && r.to === me.id);
    if (reverse) {
      db.requests = db.requests.filter(r => r.id !== reverse.id);
      db.friends.push({ a: me.id, b: target.id, at: Date.now() });
      save();
      pushTo([me.id, target.id], 'friend', {});
      return ok(res, { added: true, user: pub(target) });
    }
    const reqRow = { id: nuid(), from: me.id, to: target.id, at: Date.now() };
    db.requests.push(reqRow);
    save();
    pushTo([target.id], 'friend', { request: rview(reqRow) });
    return ok(res, { sent: true, request: rview(reqRow) });
  }

  /* 同意 / 拒绝好友申请 */
  if (method === 'POST' && p === '/api/friends/accept') {
    const r = db.requests.find(x => x.id === body.requestId);
    if (!r) return fail(res, 404, '申请不存在或已处理');
    if (r.to !== me.id) return fail(res, 403, '这条申请不是发给你的');
    db.requests = db.requests.filter(x => x.id !== r.id);
    if (!areFriends(r.from, r.to)) db.friends.push({ a: r.from, b: r.to, at: Date.now() });
    save();
    pushTo([r.from, r.to], 'friend', {});
    return ok(res, { friend: pub(userById(r.from)) });
  }

  if (method === 'POST' && p === '/api/friends/decline') {
    const r = db.requests.find(x => x.id === body.requestId);
    if (!r) return fail(res, 404, '申请不存在或已处理');
    if (r.to !== me.id) return fail(res, 403, '这条申请不是发给你的');
    db.requests = db.requests.filter(x => x.id !== r.id);
    save();
    pushTo([r.from], 'friend', {});
    return ok(res, {});
  }

  /* 删除好友 */
  if (method === 'POST' && p === '/api/friends/remove') {
    const other = userById(body.id);
    if (!other) return fail(res, 404, '用户不存在');
    db.friends = db.friends.filter(f => !((f.a === me.id && f.b === other.id) || (f.a === other.id && f.b === me.id)));
    save();
    pushTo([me.id, other.id], 'friend', {});
    return ok(res, {});
  }

  /* 建群 */
  if (method === 'POST' && p === '/api/groups') {
    const name = String(body.name || '').trim();
    if (name.length < 1 || name.length > 20) return fail(res, 400, '群名请填 1-20 个字符');
    const invited = (Array.isArray(body.members) ? body.members : [])
      .filter(id => id !== me.id && userById(id) && areFriends(me.id, id));
    const g = {
      id: nuid(), name, owner: me.id,
      members: [me.id, ...new Set(invited)],
      createdAt: Date.now()
    };
    db.groups.push(g);
    save();
    pushTo(g.members, 'group', { group: gview(g) });
    return ok(res, { group: gview(g) });
  }

  /* 群操作：拉人 / 退群 / 改群名 */
  let gm = /^\/api\/groups\/([^/]+)\/(invite|leave|rename)$/.exec(p);
  if (method === 'POST' && gm) {
    const g = groupById(decodeURIComponent(gm[1]));
    if (!g) return fail(res, 404, '群不存在');
    if (!g.members.includes(me.id)) return fail(res, 403, '你不在这个群里');

    if (gm[2] === 'invite') {
      const ids = (Array.isArray(body.members) ? body.members : [])
        .filter(id => userById(id) && !g.members.includes(id));
      g.members.push(...ids);
      save();
      pushTo(g.members, 'group', { group: gview(g) });
      return ok(res, { group: gview(g) });
    }
    if (gm[2] === 'leave') {
      g.members = g.members.filter(id => id !== me.id);
      if (g.members.length === 0) db.groups = db.groups.filter(x => x.id !== g.id);
      else if (g.owner === me.id) g.owner = g.members[0];
      save();
      pushTo([...g.members, me.id], 'group', {});
      return ok(res, {});
    }
    if (gm[2] === 'rename') {
      if (g.owner !== me.id) return fail(res, 403, '只有群主能改群名');
      const name = String(body.name || '').trim();
      if (!name) return fail(res, 400, '群名不能为空');
      g.name = name.slice(0, 20);
      save();
      pushTo(g.members, 'group', { group: gview(g) });
      return ok(res, { group: gview(g) });
    }
  }

  /* 会话列表 */
  if (method === 'GET' && p === '/api/conversations') {
    const list = [];
    for (const fid of friendIdsOf(me.id)) {
      const conv = dmConv(me.id, fid);
      const last = lastMsg(conv);
      list.push({
        id: conv, kind: 'dm', peerId: fid,
        name: userById(fid).name, emoji: userById(fid).emoji || '🙂',
        online: isOnline(fid),
        last: last ? brief(last) : null
      });
    }
    for (const g of db.groups) {
      if (!g.members.includes(me.id)) continue;
      const conv = 'g:' + g.id;
      const last = lastMsg(conv);
      list.push({
        id: conv, kind: 'group', groupId: g.id,
        name: g.name, emoji: '👥', members: g.members.length,
        ownerId: g.owner,
        last: last ? brief(last) : null
      });
    }
    list.sort((a, b) => (b.last ? b.last.at : 0) - (a.last ? a.last.at : 0));
    return ok(res, { conversations: list });
  }

  /* 拉某会话的消息 */
  if (method === 'GET' && p === '/api/messages') {
    const conv = String(url.searchParams.get('conv') || '');
    if (!canAccess(me.id, conv)) return fail(res, 403, '你没有这个会话的权限');
    const since = Number(url.searchParams.get('since') || 0);
    const limit = Math.min(Number(url.searchParams.get('limit') || 200), 500);
    let msgs = db.messages.filter(m => m.conv === conv && m.at > since);
    if (msgs.length > limit) msgs = msgs.slice(-limit);
    return ok(res, { messages: msgs.map(m => Object.assign({}, m, { fromMe: m.from === me.id, fromName: nameOf(m.from) })) });
  }

  /* 发消息 / 分享 */
  if (method === 'POST' && p === '/api/messages') {
    const conv = String(body.conv || '');
    if (!canAccess(me.id, conv)) return fail(res, 403, '你没有这个会话的权限');
    const type = String(body.type || 'text');
    if (!['text', 'course', 'schedule', 'file', 'image', 'system', 'dorm', 'life'].includes(type)) {
      return fail(res, 400, '不支持的分享类型');
    }
    const text = String(body.text || '').slice(0, 4000);
    if (type === 'text' && !text.trim()) return fail(res, 400, '不能发空消息');

    const payload = body.payload && typeof body.payload === 'object' ? body.payload : null;
    if (payload && payload.data && String(payload.data).length > 8 * 1024 * 1024) {
      return fail(res, 413, '这个文件太大了，请选 6MB 以内的');
    }

    const msg = {
      id: nuid(), conv, from: me.id, at: Date.now(),
      type, text, payload: payload || null
    };
    db.messages.push(msg);
    if (db.messages.length > MAX_MSG) db.messages = db.messages.slice(-MAX_MSG);
    save();

    const out = Object.assign({}, msg, { fromName: me.name, fromEmoji: me.emoji || '🙂' });
    pushTo(membersOf(conv) || [], 'message', { conv, message: Object.assign({}, out, { fromMe: false }) });
    return ok(res, { message: Object.assign({}, out, { fromMe: true }) });
  }

  /* 正在输入 */
  if (method === 'POST' && p === '/api/typing') {
    const conv = String(body.conv || '');
    if (!canAccess(me.id, conv)) return fail(res, 403, '无权限');
    const others = (membersOf(conv) || []).filter(id => id !== me.id);
    pushTo(others, 'typing', { conv, uid: me.id, name: me.name });
    return ok(res, {});
  }

  /* SSE 长连接 */
  if (method === 'GET' && p === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');

    if (!clients.has(me.id)) clients.set(me.id, new Set());
    const wasOffline = clients.get(me.id).size === 0;
    clients.get(me.id).add(res);
    if (wasOffline) pushTo(friendIdsOf(me.id).concat(groupMateIds(me.id)), 'presence', { uid: me.id, online: true });

    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) { } }, 25000);

    req.on('close', () => {
      clearInterval(ping);
      const set = clients.get(me.id);
      if (set) {
        set.delete(res);
        if (set.size === 0) {
          clients.delete(me.id);
          pushTo(friendIdsOf(me.id).concat(groupMateIds(me.id)), 'presence', { uid: me.id, online: false });
        }
      }
    });
    return; // 长连接不结束响应
  }

  return fail(res, 404, '接口不存在：' + method + ' ' + p);
}

/* ============================ 小助手 ============================ */

function nameOf(uid) {
  const u = userById(uid);
  return u ? u.name : '（已注销）';
}

function gview(g) {
  return {
    id: g.id, name: g.name, ownerId: g.owner,
    members: g.members.map(id => pub(userById(id))).filter(Boolean),
    createdAt: g.createdAt
  };
}

function rview(r) {
  return { id: r.id, from: pub(userById(r.from)), to: pub(userById(r.to)), at: r.at };
}

function lastMsg(conv) {
  for (let i = db.messages.length - 1; i >= 0; i--) {
    if (db.messages[i].conv === conv) return db.messages[i];
  }
  return null;
}

function brief(m) {
  const map = { text: m.text, course: '[课表]', schedule: '[日程]', file: '[文件] ' + (m.payload && m.payload.name || ''), image: '[图片]', system: m.text, dorm: '[宿舍区信息]', life: '[生活区信息]' };
  return { at: m.at, from: m.from, name: nameOf(m.from), type: m.type, text: (map[m.type] || '').slice(0, 40) };
}

function groupMateIds(uid) {
  const ids = new Set();
  for (const g of db.groups) if (g.members.includes(uid)) g.members.forEach(id => ids.add(id));
  ids.delete(uid);
  return Array.from(ids);
}

/* ============================ 启动 ============================ */

async function main() {
  await initStore();       // 云上先连数据库，再开始接请求

  server.listen(PORT, '0.0.0.0', () => {
    const ips = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const it of list || []) {
        if (it.family === 'IPv4' && !it.internal) ips.push(it.address);
      }
    }
    console.log('');
    console.log('  ✅ 大学生智能日程助手 · 社交服务已启动');
    console.log('  ------------------------------------------------');
    console.log('  本机访问：  ' + (process.env.RENDER ? '' : 'http://127.0.0.1:' + PORT));
    if (!process.env.RENDER) {
      if (ips.length) {
        console.log('  局域网访问：' + ips.map(ip => 'http://' + ip + ':' + PORT).join('  '));
        console.log('              （同学连同一个 WiFi 即可互加好友聊天）');
      }
    }
    console.log('  用户数：' + db.users.length + '   存储：' + (pool ? 'Postgres' : 'data.json（本地文件）'));
    console.log('  关闭此窗口或按 Ctrl+C 停止服务。');
    console.log('');
  });
}

main().catch(e => {
  console.error('启动失败：', e);
  process.exit(1);
});

process.on('SIGINT', async () => {
  console.log('\n正在保存数据并退出...');
  try {
    if (pool) await pool.query('INSERT INTO app_state (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data', [JSON.stringify(db)]);
    else fs.writeFileSync(DATA_FILE, JSON.stringify(db), 'utf8');
  } catch (_) { }
  process.exit(0);
});
