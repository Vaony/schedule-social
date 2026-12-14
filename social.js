/* =========================================================================
 * 大学生智能日程助手 —— 社交模块（前端）
 * 依赖: server.js 提供的 /api/* 接口 + SSE 实时推送
 * 与主页面共用 localStorage: mySchedules / myCourses / myZoneFiles
 * ========================================================================= */
(function () {
  'use strict';

  const LS_TOKEN = 'socialToken';
  const LS_READ = 'socialLastRead';
  const ZONES = ['教学区', '宿舍区', '活动区', '生活区'];
  const MAX_FILE = 6 * 1024 * 1024;

  const S = {
    token: '', me: null,
    friends: [], groups: [], requests: [],
    convs: [], active: null, msgs: [],
    online: new Set(), unread: {}, read: {},
    es: null, typingTimer: null, lastTypingAt: 0
  };

  /* ---------------------------- 小工具 ---------------------------- */

  const $ = sel => document.querySelector(sel);

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function fmt(ts) {
    if (!ts) return '';
    const d = new Date(ts), n = new Date();
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === n.toDateString()) return hm;
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
  }

  function sizeText(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1024 / 1024).toFixed(2) + ' MB';
  }

  let toastTimer = null;
  function toast(msg, isErr) {
    let el = $('#soc-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'soc-toast';
      el.className = 'soc-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'soc-toast show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'soc-toast'; }, 2600);
  }

  const lsJSON = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) || def; } catch (e) { return def; } };

  /* ---------------------------- 接口封装 ---------------------------- */

  async function api(path, opt) {
    opt = opt || {};
    let res;
    try {
      res = await fetch('/api' + path, {
        method: opt.method || 'GET',
        headers: Object.assign({ 'Content-Type': 'application/json' },
          S.token ? { Authorization: 'Bearer ' + S.token } : {}),
        body: opt.body ? JSON.stringify(opt.body) : undefined
      });
    } catch (e) {
      throw new Error('连不上服务器：请先双击 start.cmd 启动服务，然后用 http://127.0.0.1:8788 打开页面');
    }
    const data = await res.json().catch(() => ({ ok: false, error: '服务器返回了无法解析的内容' }));
    if (res.status === 401 && S.token) {
      doLogout(true);
      throw new Error('登录已过期，请重新登录');
    }
    if (!res.ok || data.ok === false) throw new Error(data.error || ('请求失败：' + res.status));
    return data;
  }

  /* ---------------------------- 登录 / 注册 ---------------------------- */

  function renderAuth(mode) {
    mode = mode || 'login';
    const panel = $('#social-panel');
    panel.innerHTML = `
      <div class="soc-auth">
        <h2>👥 找同学一起卷</h2>
        <p class="sub">加好友 · 建群 · 互传日程 / 课表 / 文件 / 图片</p>
        <div class="soc-tabs">
          <button data-act="auth-mode" data-mode="login" class="${mode === 'login' ? 'on' : ''}">登录</button>
          <button data-act="auth-mode" data-mode="register" class="${mode === 'register' ? 'on' : ''}">注册</button>
        </div>
        <div class="soc-field">
          <label>昵称</label>
          <input id="soc-name" maxlength="16" placeholder="2-16 个字，好友靠它搜到你" autocomplete="username">
        </div>
        <div class="soc-field">
          <label>密码</label>
          <input id="soc-pass" type="password" placeholder="至少 6 位" autocomplete="current-password">
        </div>
        <div class="soc-err" id="soc-auth-err"></div>
        <button data-act="auth-submit" data-mode="${mode}" style="width:100%;">${mode === 'login' ? '登 录' : '注册并进入'}</button>
        <div class="soc-hint">
          演示提示：用两个浏览器（或 1 个正常窗口 + 1 个无痕窗口）注册两个账号，
          就能真实体验「加好友 → 对方收到申请 → 同意 → 聊天 → 分享课表一键导入」的完整流程。
        </div>
      </div>`;
    const pass = $('#soc-pass');
    if (pass) pass.addEventListener('keydown', e => { if (e.key === 'Enter') doAuth(mode); });
    setTimeout(() => { const n = $('#soc-name'); if (n) n.focus(); }, 30);
  }

  async function doAuth(mode) {
    const name = ($('#soc-name').value || '').trim();
    const pass = $('#soc-pass').value || '';
    const err = $('#soc-auth-err');
    err.textContent = '';
    if (name.length < 2) { err.textContent = '昵称至少 2 个字'; return; }
    if (pass.length < 6) { err.textContent = '密码至少 6 位'; return; }
    try {
      const data = await api(mode === 'login' ? '/login' : '/register', { method: 'POST', body: { name, pass } });
      S.token = data.token;
      localStorage.setItem(LS_TOKEN, S.token);
      S.me = data.user;
      await enterApp();
      toast(mode === 'login' ? '欢迎回来，' + S.me.name : '注册成功，开始加好友吧');
    } catch (e) {
      err.textContent = e.message;
    }
  }

  function doLogout(silent) {
    if (S.token && !silent) api('/logout', { method: 'POST' }).catch(() => { });
    localStorage.removeItem(LS_TOKEN);
    S.token = ''; S.me = null; S.convs = []; S.msgs = []; S.active = null;
    S.friends = []; S.groups = []; S.requests = []; S.unread = {};
    if (S.es) { S.es.close(); S.es = null; }
    updateNavBadge();
    renderAuth('login');
    if (!silent) toast('已退出登录');
  }

  /* ---------------------------- 主界面骨架 ---------------------------- */

  function renderShell() {
    const panel = $('#social-panel');
    panel.innerHTML = `
      <div class="soc-wrap">
        <aside class="soc-side">
          <div class="soc-me" id="soc-me"></div>

          <div class="soc-sec">
            <div class="soc-sec-title"><span>加好友</span></div>
            <div class="soc-search">
              <input type="text" id="soc-q" placeholder="搜昵称" maxlength="16">
              <button data-act="search">搜索</button>
            </div>
            <div class="soc-list" id="soc-search-list" style="margin-top:8px"></div>
          </div>

          <div class="soc-sec" id="soc-req-sec" hidden>
            <div class="soc-sec-title"><span>好友申请 <span class="soc-dot" style="display:inline-block"></span></span></div>
            <div class="soc-list" id="soc-req-list"></div>
          </div>

          <div class="soc-sec">
            <div class="soc-sec-title">
              <span>消息</span>
              <button class="soc-mini" data-act="new-group">+ 建群</button>
            </div>
            <div class="soc-list" id="soc-conv-list"></div>
          </div>
        </aside>

        <section class="soc-chat">
          <header class="soc-chat-head" id="soc-head"></header>
          <div class="soc-msgs" id="soc-msgs"></div>
          <div class="soc-typing" id="soc-typing"></div>
          <div class="soc-composer" id="soc-composer"></div>
        </section>
      </div>

      <div class="soc-modal" id="soc-modal" hidden></div>`;
  }

  /* ---------------------------- 渲染：我 / 申请 / 会话 ---------------------------- */

  function renderMe() {
    const el = $('#soc-me');
    if (!el || !S.me) return;
    el.innerHTML = `
      <div class="em">${esc(S.me.emoji || '🙂')}</div>
      <div style="min-width:0;flex:1">
        <div class="nm">${esc(S.me.name)}</div>
        <div class="st">已登录 · 点这里退出</div>
      </div>
      <button class="soc-mini" data-act="logout">退出</button>`;
  }

  function renderReqs() {
    const sec = $('#soc-req-sec'), list = $('#soc-req-list');
    if (!sec) return;
    const mine = S.requests.filter(r => r.to && r.to.id === S.me.id);
    sec.hidden = mine.length === 0;
    list.innerHTML = mine.map(r => `
      <div class="soc-row" style="cursor:default">
        <div class="av">${esc(r.from.emoji || '🙂')}</div>
        <div class="meta"><div class="nm">${esc(r.from.name)}</div><div class="lm">请求加你为好友</div></div>
        <button class="soc-mini" data-act="accept" data-id="${r.id}">同意</button>
        <button class="soc-mini" data-act="decline" data-id="${r.id}" style="background:#FEE2E2;color:#B91C1C">拒绝</button>
      </div>`).join('');
  }

  function renderConvs() {
    const list = $('#soc-conv-list');
    if (!list) return;
    if (!S.convs.length) {
      list.innerHTML = '<div class="soc-empty">还没有好友和群，先在右上角搜索昵称加好友吧</div>';
      return;
    }
    list.innerHTML = S.convs.map(c => {
      const badge = S.unread[c.id] || 0;
      const on = c.id === S.active;
      let sub = c.last ? (c.last.from === S.me.id ? '我：' : (c.kind === 'group' ? c.last.name + '：' : '')) + c.last.text : '开始聊天';
      const dot = c.kind === 'dm'
        ? `<span class="soc-dot ${S.online.has(c.peerId) ? '' : 'off'}" title="${S.online.has(c.peerId) ? '在线' : '离线'}"></span>`
        : '';
      return `
        <div class="soc-row ${on ? 'on' : ''}" data-act="open-conv" data-conv="${esc(c.id)}">
          <div class="av">${esc(c.emoji)}</div>
          <div class="meta">
            <div class="nm">${esc(c.name)}${c.kind === 'group' ? ' <span style="font-size:11px;color:#9CA3AF">(' + c.members + '人)</span>' : ''} ${dot}</div>
            <div class="lm">${esc(sub)}</div>
          </div>
          ${badge ? `<span class="badge">${badge > 99 ? '99+' : badge}</span>` : ''}
        </div>`;
    }).join('');
  }

  function updateNavBadge() {
    const btn = $('#nav-social');
    if (!btn) return;
    const total = Object.values(S.unread).reduce((a, b) => a + b, 0);
    btn.innerHTML = '社交' + (total ? `<span class="cnt">${total > 99 ? '99+' : total}</span>` : '');
  }

  function renderSearchResult(users) {
    const box = $('#soc-search-list');
    if (!box) return;
    if (!users.length) { box.innerHTML = '<div class="soc-empty">没找到这个人，检查一下昵称？</div>'; return; }
    box.innerHTML = users.map(u => {
      let btn;
      if (u.friend) btn = '<span class="soc-mini" style="background:#D1FAE5;color:#065F46">已是好友</span>';
      else if (u.pending) btn = '<span class="soc-mini" style="background:#FEF3C7;color:#92400E">已申请</span>';
      else btn = `<button class="soc-mini" data-act="add-friend" data-id="${u.id}">加好友</button>`;
      return `
        <div class="soc-row" style="cursor:default">
          <div class="av">${esc(u.emoji || '🙂')}</div>
          <div class="meta"><div class="nm">${esc(u.name)}</div></div>
          ${btn}
        </div>`;
    }).join('');
  }

  /* ---------------------------- 渲染：聊天区 ---------------------------- */

  function renderHead() {
    const head = $('#soc-head');
    const conv = S.convs.find(c => c.id === S.active);
    if (!conv) {
      head.innerHTML = '<div><div class="t">选择一位好友或群聊</div><div class="s">左边可以搜索昵称加好友</div></div>';
      return;
    }
    if (conv.kind === 'group') {
      const g = S.groups.find(x => x.id === conv.groupId);
      const names = g ? g.members.map(m => m.name).join('、') : '';
      head.innerHTML = `<div>
          <div class="t">👥 ${esc(conv.name)}</div>
          <div class="s">${conv.members} 人：${esc(names)}</div>
        </div>
        <button class="soc-mini" data-act="leave-group" data-id="${esc(conv.groupId)}">退出群</button>`;
    } else {
      const online = S.online.has(conv.peerId);
      head.innerHTML = `<div>
          <div class="t">${esc(conv.name)}</div>
          <div class="s">${online ? '🟢 在线' : '⚪ 离线'}</div>
        </div>
        <button class="soc-mini" data-act="remove-friend" data-id="${esc(conv.peerId)}">删除好友</button>`;
    }
  }

  function composerHTML() {
    if (!S.active) return '';
    const isGroup = String(S.active).startsWith('g:');
    return `
      <div class="soc-tools">
        <button data-act="share-schedule">📅 分享我的日程</button>
        <button data-act="share-course">📚 分享我的课表</button>
        <button data-act="share-dorm">🏠 分享宿舍区</button>
        <button data-act="share-life">🍔 分享生活区</button>
        <button data-act="share-image">🖼️ 发图片</button>
        <button data-act="share-file">📎 发文件</button>
        ${isGroup ? '<button data-act="invite">➕ 拉人进群</button>' : ''}
      </div>
      <div class="soc-sendline">
        <textarea id="soc-text" placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"></textarea>
        <button data-act="send">发送</button>
      </div>`;
  }

  function emojiOf(m) {
    if (m.fromMe) return (S.me && S.me.emoji) || '🙂';
    if (m.fromEmoji) return m.fromEmoji;
    const conv = S.convs.find(c => c.id === m.conv);
    if (conv && conv.kind === 'dm') return conv.emoji;
    const f = S.friends.find(f => f.id === m.from);
    return (f && f.emoji) || '🙂';
  }

  function shareHTML(m) {
    const p = m.payload || {};
    const canUse = !m.fromMe;

    if (m.type === 'course') {
      const cs = p.courses || [];
      const rows = cs.slice(0, 6).map(c =>
        `<div class="ln">${esc(c.day)} ${esc(c.start)}-${esc(c.end)} · ${esc(c.name)}${c.room ? ' @' + esc(c.room) : ''}</div>`
      ).join('');
      return `<div class="soc-share">
          <div class="hd">📚 分享了课表（${cs.length} 门课）</div>
          ${rows}${cs.length > 6 ? `<div class="ln">…还有 ${cs.length - 6} 门</div>` : ''}
          ${canUse ? `<div class="act"><button data-act="import-course" data-id="${m.id}">一键导入我的课表</button></div>` : ''}
        </div>`;
    }

    if (m.type === 'schedule') {
      const ts = p.tasks || [];
      const rows = ts.slice(0, 5).map(t =>
        `<div class="ln">${esc(t.title)} · ${esc(t.deadline || '无时间')} · ${esc(t.zone || '')}</div>`
      ).join('');
      return `<div class="soc-share">
          <div class="hd">📅 分享了日程表（${ts.length} 条）</div>
          ${rows}${ts.length > 5 ? `<div class="ln">…还有 ${ts.length - 5} 条</div>` : ''}
          ${canUse ? `<div class="act"><button data-act="import-schedule" data-id="${m.id}">把这些日程加到我的日程表</button></div>` : ''}
        </div>`;
    }

    if (m.type === 'dorm') {
      const notices = p.notices || [];
      const duty = p.duty || {};
      const tasks = p.tasks || [];
      const rows = notices.slice(0, 3).map(n => `<div class="ln">📌 ${esc(n.text)}</div>`).join('');
      const hasDuty = duty.ground || duty.toilet || duty.logistics || duty.trash;
      return `<div class="soc-share">
          <div class="hd">🏠 分享了宿舍区信息</div>
          <div class="ln">公告 ${notices.length} 条 · 任务 ${tasks.length} 条</div>
          ${hasDuty ? `<div class="ln">值日：${esc(duty.ground || '-')} / ${esc(duty.toilet || '-')} / ${esc(duty.logistics || '-')} / ${esc(duty.trash || '-')}</div>` : ''}
          ${(duty.silentNoon || duty.silentNight) ? `<div class="ln">静音：中午 ${esc(duty.silentNoon || '-')}，晚上 ${esc(duty.silentNight || '-')}</div>` : ''}
          ${rows}${notices.length > 3 ? `<div class="ln">…还有 ${notices.length - 3} 条公告</div>` : ''}
          ${canUse ? `<div class="act"><button data-act="import-dorm" data-id="${m.id}">覆盖导入我的宿舍区</button></div>` : ''}
        </div>`;
    }

    if (m.type === 'life') {
      const food = p.food || [];
      const job = p.job || [];
      const rows = [...food, ...job].slice(0, 5).map(i => `<div class="ln">${esc(i.text)}</div>`).join('');
      return `<div class="soc-share">
          <div class="hd">🍔 分享了生活区信息</div>
          <div class="ln">🍜 美食 ${food.length} 条 · 💼 兼职 ${job.length} 条</div>
          ${rows}
          ${canUse ? `<div class="act"><button data-act="import-life" data-id="${m.id}">一键导入我的生活区（重复的自动跳过）</button></div>` : ''}
        </div>`;
    }

    if (m.type === 'file') {
      const zones = ZONES.map(z => `<option value="${z}" ${z === '教学区' ? 'selected' : ''}>${z}</option>`).join('');
      return `<div class="soc-share">
          <div class="hd">📎 分享了文件</div>
          <div class="ln"><b>${esc(p.name || '未命名')}</b> · ${sizeText(p.size)}</div>
          ${canUse ? `<div class="act">
              <select id="zone-${m.id}">${zones}</select>
              <button data-act="save-file" data-id="${m.id}">保存到我的文件柜</button>
              <a href="${p.data || '#'}" download="${esc(p.name || 'file')}" style="font-size:12px;color:#4F46E5;align-self:center">先下载看看</a>
            </div>` : ''}
        </div>`;
    }

    if (m.type === 'image') {
      const zones = ZONES.map(z => `<option value="${z}" ${z === '教学区' ? 'selected' : ''}>${z}</option>`).join('');
      return `<div class="soc-share">
          <div class="hd">🖼️ 分享了图片</div>
          <div class="ln">${esc(p.name || '图片')} · ${sizeText(p.size)}</div>
          ${canUse ? `<div class="act">
              <select id="zone-${m.id}">${zones}</select>
              <button data-act="save-file" data-id="${m.id}">保存到我的文件柜</button>
            </div>` : ''}
        </div>`;
    }
    return '';
  }

  function msgHTML(m) {
    if (m.type === 'system') return `<div class="soc-sys">${esc(m.text)}</div>`;
    const me = m.fromMe;
    let inner;
    if (m.type === 'text') {
      inner = `<div class="soc-bubble">${esc(m.text)}</div>`;
    } else if (m.type === 'image') {
      inner = `<div class="soc-bubble" style="padding:6px"><img class="soc-img" src="${m.payload && m.payload.data}" alt="图片"></div>`;
    } else {
      inner = shareHTML(m);   // 分享卡片自带样式，不再套气泡（避免 pre-wrap 撑出空行）
    }
    return `<div class="soc-msg ${me ? 'me' : ''}">
        <div class="av">${esc(emojiOf(m))}</div>
        <div class="body">
          ${me ? '' : `<div class="who">${esc(m.fromName || '')}</div>`}
          ${inner}
          <div class="who" style="margin-top:4px">${fmt(m.at)}</div>
        </div>
      </div>`;
  }

  function renderMsgs(keepScroll) {
    const box = $('#soc-msgs');
    if (!box) return;
    const conv = S.convs.find(c => c.id === S.active);
    if (!conv) {
      box.innerHTML = '<div class="soc-placeholder">💬<br>还没有选择聊天对象</div>';
      return;
    }
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.innerHTML = S.msgs.length
      ? S.msgs.map(msgHTML).join('')
      : '<div class="soc-placeholder">还没有消息，打个招呼吧 👋</div>';
    if (!keepScroll || nearBottom) {
      const toBottom = () => { box.scrollTop = box.scrollHeight; };
      toBottom();
      requestAnimationFrame(toBottom);
      setTimeout(toBottom, 80);
    }
  }

  function renderComposer() {
    const box = $('#soc-composer');
    if (!box) return;
    box.innerHTML = composerHTML();
  }

  function renderAll() {
    renderMe();
    renderReqs();
    renderConvs();
    renderHead();
    renderMsgs();
    renderComposer();
    updateNavBadge();
  }

  /* ---------------------------- 数据刷新 ---------------------------- */

  async function refreshBase() {
    const d = await api('/bootstrap');
    S.me = d.user;
    S.friends = d.friends || [];
    S.groups = d.groups || [];
    S.requests = d.requests || [];
    S.online = new Set(d.online || []);
    await refreshConvs();
  }

  async function refreshConvs() {
    const d = await api('/conversations');
    S.convs = d.conversations || [];
    S.convs.forEach(c => {
      if (S.unread[c.id] == null) {
        const seen = S.read[c.id] || 0;
        S.unread[c.id] = c.last && c.last.at > seen ? 1 : 0;
      }
    });
  }

  let refreshTimer = null;
  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(async () => {
      refreshTimer = null;
      try {
        await refreshBase(); renderAll();
        const q = $('#soc-q');
        if (q && q.value.trim()) doSearch().catch(() => { });   // 搜索结果状态跟着刷新
      }
      catch (e) { console.warn(e.message); }
    }, 150);
  }

  /* ---------------------------- 实时连接 ---------------------------- */

  function connectStream() {
    if (S.es) { S.es.close(); S.es = null; }
    const es = new EventSource('/api/stream?token=' + encodeURIComponent(S.token));
    S.es = es;

    es.addEventListener('message', ev => {
      const data = JSON.parse(ev.data);
      const m = data.message;
      m.fromMe = m.from === S.me.id;
      if (S.msgs.some(x => x.id === m.id)) return;
      if (m.conv === S.active) {
        S.msgs.push(m);
        renderMsgs();
        markRead(m.conv);
        renderConvs();
      } else {
        S.unread[m.conv] = (S.unread[m.conv] || 0) + 1;
        updateNavBadge();
        renderConvs();
        if (!m.fromMe) {
          const conv = S.convs.find(c => c.id === m.conv);
          toast((conv ? conv.name : '收到') + '：' + briefText(m));
        }
      }
      refreshConvs().then(() => { renderConvs(); updateNavBadge(); }).catch(() => { });
    });

    es.addEventListener('friend', () => scheduleRefresh());
    es.addEventListener('group', ev => {
      const data = JSON.parse(ev.data);
      if (data && data.group) {
        const i = S.groups.findIndex(g => g.id === data.group.id);
        if (i >= 0) S.groups[i] = data.group; else S.groups.push(data.group);
      }
      scheduleRefresh();
    });
    es.addEventListener('presence', ev => {
      const d = JSON.parse(ev.data);
      if (d.online) S.online.add(d.uid); else S.online.delete(d.uid);
      renderConvs();
      renderHead();
    });
    es.addEventListener('typing', ev => {
      const d = JSON.parse(ev.data);
      if (d.conv !== S.active) return;
      showTyping(d.name + ' 正在输入…');
    });
  }

  function briefText(m) {
    if (m.type === 'text') return (m.text || '').slice(0, 20);
    if (m.type === 'course') return '[课表]';
    if (m.type === 'schedule') return '[日程]';
    if (m.type === 'dorm') return '[宿舍区信息]';
    if (m.type === 'life') return '[生活区信息]';
    if (m.type === 'file') return '[文件] ' + ((m.payload && m.payload.name) || '');
    if (m.type === 'image') return '[图片]';
    return '[消息]';
  }

  let typingHideTimer = null;
  function showTyping(text) {
    const el = $('#soc-typing');
    if (!el) return;
    el.textContent = text;
    clearTimeout(typingHideTimer);
    typingHideTimer = setTimeout(() => { el.textContent = ''; }, 2500);
  }

  /* ---------------------------- 会话操作 ---------------------------- */

  async function openConv(conv) {
    S.active = conv;
    markRead(conv);
    renderConvs();
    renderHead();
    renderComposer();
    $('#soc-msgs').innerHTML = '<div class="soc-placeholder">加载中…</div>';
    try {
      const d = await api('/messages?conv=' + encodeURIComponent(conv));
      S.msgs = (d.messages || []).map(m => Object.assign({}, m, { fromMe: m.from === S.me.id }));
      renderMsgs();
    } catch (e) {
      $('#soc-msgs').innerHTML = `<div class="soc-placeholder">${esc(e.message)}</div>`;
    }
  }

  function markRead(conv) {
    if (!conv) return;
    S.read[conv] = Date.now();
    S.unread[conv] = 0;
    try { localStorage.setItem(LS_READ, JSON.stringify(S.read)); } catch (e) { }
    updateNavBadge();
  }

  async function send(payload) {
    if (!S.active) return;
    const d = await api('/messages', { method: 'POST', body: Object.assign({ conv: S.active }, payload) });
    const m = Object.assign({}, d.message, { fromMe: true });
    if (!S.msgs.some(x => x.id === m.id)) S.msgs.push(m);
    renderMsgs();
    markRead(S.active);
  }

  async function sendText() {
    const ta = $('#soc-text');
    if (!ta) return;
    const text = ta.value.trim();
    if (!text) return;
    ta.value = '';
    try { await send({ type: 'text', text }); }
    catch (e) { ta.value = text; toast(e.message, true); }
  }

  async function doSearch() {
    const q = ($('#soc-q').value || '').trim();
    if (!q) return;
    try {
      const d = await api('/search?q=' + encodeURIComponent(q));
      renderSearchResult(d.users || []);
    } catch (e) { toast(e.message, true); }
  }

  /* ---------------------------- 分享 ---------------------------- */

  async function shareSchedule() {
    const tasks = lsJSON('mySchedules', []);
    if (!tasks.length) return toast('你的日程表还是空的，先去「总日程」加几条吧', true);
    if (!confirm('把当前 ' + tasks.length + ' 条日程分享给这个会话？')) return;
    try {
      await send({
        type: 'schedule', text: '分享了我的日程表',
        payload: {
          tasks: tasks.map(t => ({
            title: t.title, deadline: t.deadline, location: t.location,
            zone: t.zone, priority: t.priority, todos: t.todos || []
          }))
        }
      });
      toast('日程已分享');
    } catch (e) { toast(e.message, true); }
  }

  async function shareCourses() {
    const courses = lsJSON('myCourses', []);
    if (!courses.length) return toast('你的课表还是空的，先去「教学区」导入课表', true);
    if (!confirm('把当前 ' + courses.length + ' 门课分享给这个会话？对方可以一键导入。')) return;
    try {
      await send({
        type: 'course', text: '分享了我的课表',
        payload: {
          courses: courses.map(c => ({ day: c.day, week: c.week, name: c.name, room: c.room, start: c.start, end: c.end }))
        }
      });
      toast('课表已分享');
    } catch (e) { toast(e.message, true); }
  }

  async function shareDorm() {
    const notices = lsJSON('myDormNotices', []);
    const duty = lsJSON('myDuty', {});
    const tasks = lsJSON('mySchedules', []).filter(t => t.zone === '宿舍区');
    const hasDuty = ['ground', 'toilet', 'logistics', 'trash', 'silentNoon', 'silentNight'].some(k => duty[k]);
    if (!notices.length && !tasks.length && !hasDuty) return toast('你的宿舍区还是空的，先去「宿舍区」填点内容', true);
    if (!confirm('把宿舍区信息（公告 ' + notices.length + ' 条、值日/静音安排、任务 ' + tasks.length + ' 条）分享给这个会话？\n对方导入后会【完全覆盖】他的宿舍区。')) return;
    try {
      await send({
        type: 'dorm', text: '分享了我的宿舍区信息',
        payload: {
          notices: notices.map(n => ({ text: n.text })),
          duty: {
            ground: duty.ground || '', toilet: duty.toilet || '', logistics: duty.logistics || '', trash: duty.trash || '',
            silentNoon: duty.silentNoon || '', silentNight: duty.silentNight || ''
          },
          tasks: tasks.map(t => ({
            title: t.title, deadline: t.deadline, location: t.location, priority: t.priority, todos: t.todos || []
          }))
        }
      });
      toast('宿舍区信息已分享');
    } catch (e) { toast(e.message, true); }
  }

  async function shareLife() {
    const items = lsJSON('myLifeItems', { food: [], job: [] });
    const food = items.food || [];
    const job = items.job || [];
    if (!food.length && !job.length) return toast('你的生活区还是空的，先去「生活区」发点信息', true);
    if (!confirm('把生活区信息（美食 ' + food.length + ' 条、兼职 ' + job.length + ' 条）分享给这个会话？')) return;
    try {
      await send({
        type: 'life', text: '分享了我的生活区信息',
        payload: { food: food.map(i => ({ text: i.text })), job: job.map(i => ({ text: i.text })) }
      });
      toast('生活区信息已分享');
    } catch (e) { toast(e.message, true); }
  }

  function pickFile(kind) {
    const input = document.createElement('input');
    input.type = 'file';
    if (kind === 'image') input.accept = 'image/*';
    input.onchange = () => {
      const file = input.files && input.files[0];
      if (!file) return;
      if (file.size > MAX_FILE) return toast('文件太大了，请选 6MB 以内的', true);
      const reader = new FileReader();
      reader.onload = async ev => {
        try {
          await send({
            type: kind === 'image' ? 'image' : 'file',
            text: kind === 'image' ? '发了一张图片' : '发了一个文件',
            payload: { name: file.name, size: file.size, mime: file.type, data: ev.target.result }
          });
          toast(kind === 'image' ? '图片已发送' : '文件已发送');
        } catch (e) { toast(e.message, true); }
      };
      reader.readAsDataURL(file);
    };
    input.click();
  }

  /* ---------------------------- 接收方的「一键」操作 ---------------------------- */

  function importCourses(m) {
    const incoming = (m.payload && m.payload.courses) || [];
    const mine = lsJSON('myCourses', []);
    let added = 0, dup = 0;
    incoming.forEach(c => {
      const exists = mine.some(x => x.name === c.name && x.day === c.day && x.start === c.start && x.end === c.end);
      if (exists) { dup++; return; }
      mine.push({
        id: Date.now() + Math.random(),
        day: c.day, week: c.week || '无', name: c.name,
        room: c.room || '未知', start: c.start, end: c.end
      });
      added++;
    });
    localStorage.setItem('myCourses', JSON.stringify(mine));
    if (window.renderClassTable) window.renderClassTable();
    toast(`已导入 ${added} 门课${dup ? '，跳过 ' + dup + ' 门重复的' : ''}，去「教学区」看看吧`);
    gotoTab('教学区');
  }

  // 导入宿舍区信息：完全覆盖（公告 / 值日与静音安排 / 宿舍区任务）
  function importDorm(m) {
    const p = m.payload || {};
    if (!confirm('导入后会【完全覆盖】你的宿舍区：公告、值日与静音安排、宿舍区任务都会被对方的替换。确定继续吗？')) return;
    const notices = (p.notices || [])
      .map((n, i) => ({ id: Date.now() + i, text: String((n && n.text) || '') }))
      .filter(n => n.text);
    const d = p.duty || {};
    const duty = {
      ground: String(d.ground || ''), toilet: String(d.toilet || ''),
      logistics: String(d.logistics || ''), trash: String(d.trash || ''),
      silentNoon: String(d.silentNoon || ''), silentNight: String(d.silentNight || '')
    };
    // 保留其他分区的任务，只替换宿舍区任务
    const others = lsJSON('mySchedules', []).filter(t => t.zone !== '宿舍区');
    (p.tasks || []).forEach((t, i) => {
      others.push({
        id: Date.now() + i + Math.floor(Math.random() * 1000),
        title: t.title || '未命名任务',
        deadline: t.deadline || '无',
        location: t.location || '',
        zone: '宿舍区',
        priority: t.priority || '中',
        todos: t.todos || [],
        originalText: '来自好友分享的宿舍区信息',
        isCompleted: false
      });
    });
    localStorage.setItem('myDormNotices', JSON.stringify(notices));
    localStorage.setItem('myDuty', JSON.stringify(duty));
    localStorage.setItem('mySchedules', JSON.stringify(others));
    if (window.renderDormNotices) window.renderDormNotices();
    if (window.initDormPanel) window.initDormPanel();
    if (window.renderAllZoneTasks) window.renderAllZoneTasks();
    if (window.renderSchedule) window.renderSchedule();
    if (window.renderDDays) window.renderDDays();
    toast('已覆盖导入宿舍区信息');
    gotoTab('宿舍区');
  }

  // 导入生活区信息：只添加，重复的不添加
  function importLife(m) {
    const p = m.payload || {};
    const cur = lsJSON('myLifeItems', { food: [], job: [] });
    if (!Array.isArray(cur.food)) cur.food = [];
    if (!Array.isArray(cur.job)) cur.job = [];
    let added = 0, dup = 0;
    ['food', 'job'].forEach(k => {
      (p[k] || []).forEach(it => {
        const text = String((it && it.text) || '').trim();
        if (!text) return;
        if (cur[k].some(x => String(x.text || '').trim() === text)) { dup++; return; }
        cur[k].push({ id: Date.now() + Math.floor(Math.random() * 1000), text: text });
        added++;
      });
    });
    localStorage.setItem('myLifeItems', JSON.stringify(cur));
    if (window.renderLife) window.renderLife();
    toast('已添加 ' + added + ' 条' + (dup ? '，跳过 ' + dup + ' 条重复的' : ''));
    gotoTab('生活区');
  }

  function importSchedule(m) {
    const incoming = (m.payload && m.payload.tasks) || [];
    const mine = lsJSON('mySchedules', []);
    let added = 0;
    incoming.forEach(t => {
      mine.push({
        id: Date.now() + Math.floor(Math.random() * 1000),
        title: t.title || '未命名任务',
        deadline: t.deadline || '无',
        location: t.location || '',
        zone: ZONES.includes(t.zone) ? t.zone : '教学区',
        priority: t.priority || '中',
        todos: t.todos || [],
        originalText: '来自好友分享的日程',
        isCompleted: false
      });
      added++;
    });
    localStorage.setItem('mySchedules', JSON.stringify(mine));
    if (window.renderSchedule) window.renderSchedule();
    if (window.renderAllZoneTasks) window.renderAllZoneTasks();
    if (window.renderDDays) window.renderDDays();
    toast(`已添加 ${added} 条日程到你的总日程`);
    gotoTab('全部');
  }

  function saveFile(m) {
    const sel = document.getElementById('zone-' + m.id);
    const zone = sel && ZONES.includes(sel.value) ? sel.value : '教学区';
    const p = m.payload || {};
    if (!p.data) return toast('这个附件已经失效了', true);
    const files = lsJSON('myZoneFiles', []);
    files.push({
      id: Date.now() + Math.floor(Math.random() * 1000),
      zone: zone,
      name: p.name || (m.type === 'image' ? '图片.png' : '附件'),
      data: p.data
    });
    try {
      localStorage.setItem('myZoneFiles', JSON.stringify(files));
    } catch (e) {
      return toast('本地存储满了（浏览器上限约 5MB），先清掉一些旧文件吧', true);
    }
    if (window.renderAllZoneFiles) window.renderAllZoneFiles();
    toast('已保存到 ' + zone + ' 的文件柜');
  }

  function gotoTab(name) {
    const btns = Array.prototype.slice.call(document.querySelectorAll('.nav-btn'));
    const btn = btns.find(b => b.textContent.trim().indexOf(name) === 0);
    if (btn && window.switchTab) window.switchTab(name, btn);
  }

  /* ---------------------------- 弹窗：建群 / 拉人 ---------------------------- */

  function openModal(html) {
    const modal = $('#soc-modal');
    modal.innerHTML = '<div class="box">' + html + '</div>';
    modal.hidden = false;
    modal.onclick = e => { if (e.target === modal) closeModal(); };
  }
  function closeModal() {
    const modal = $('#soc-modal');
    if (!modal) return;
    modal.hidden = true;
    modal.innerHTML = '';
  }

  function openGroupModal(existingGroup) {
    const isNew = !existingGroup;
    const chosen = new Set(existingGroup ? existingGroup.members.map(x => x.id) : []);
    const candidates = S.friends.filter(f => !chosen.has(f.id));
    if (isNew && !S.friends.length) return toast('先把同学加成好友，才能拉群', true);
    if (!isNew && !candidates.length) return toast('你的好友都已在群里了', true);

    openModal(`
      <h3>${isNew ? '👥 建一个群' : '➕ 拉人进「' + esc(existingGroup.name) + '」'}</h3>
      ${isNew ? '<div class="soc-field"><label>群名</label><input id="soc-gname" maxlength="20" placeholder="比如：高数AB互助组"></div>' : ''}
      <div class="soc-field"><label>选择好友</label></div>
      <div class="soc-pick" id="soc-pick">
        ${candidates.map(f => `
          <label><input type="checkbox" value="${f.id}"> <span>${esc(f.emoji || '🙂')} ${esc(f.name)}</span></label>
        `).join('')}
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button data-act="modal-close" style="background:#9CA3AF">取消</button>
        <button data-act="modal-confirm" data-gid="${existingGroup ? existingGroup.id : ''}">${isNew ? '创建群' : '拉进群'}</button>
      </div>`);
  }

  /* ---------------------------- 事件委托 ---------------------------- */

  function bindEvents() {
    const panel = $('#social-panel');

    panel.addEventListener('click', async e => {
      const el = e.target.closest('[data-act]');
      if (!el) return;
      const act = el.dataset.act;

      try {
        switch (act) {
          case 'auth-mode': return renderAuth(el.dataset.mode);
          case 'auth-submit': return doAuth(el.dataset.mode);
          case 'logout': return doLogout(false);

          case 'search': return doSearch();

          case 'add-friend': {
            el.disabled = true;
            const d = await api('/friends/request', { method: 'POST', body: { id: el.dataset.id } });
            toast(d.added ? '对方也申请过你，已直接成为好友' : '好友申请已发送，等对方同意');
            await doSearch();
            if (d.added) scheduleRefresh();
            return;
          }

          case 'accept':
            await api('/friends/accept', { method: 'POST', body: { requestId: el.dataset.id } });
            toast('已同意，可以聊天了');
            return scheduleRefresh();

          case 'decline':
            await api('/friends/decline', { method: 'POST', body: { requestId: el.dataset.id } });
            toast('已拒绝');
            return scheduleRefresh();

          case 'open-conv': return openConv(el.dataset.conv);

          case 'new-group': return openGroupModal(null);
          case 'invite': {
            const g = S.groups.find(x => 'g:' + x.id === S.active);
            if (!g) return toast('群信息还没加载好，稍等一下', true);
            return openGroupModal(g);
          }
          case 'modal-close': return closeModal();

          case 'modal-confirm': {
            const gid = el.dataset.gid;
            const ids = Array.prototype.slice.call(document.querySelectorAll('#soc-pick input:checked')).map(x => x.value);
            if (gid) {
              if (!ids.length) return toast('至少选一个人', true);
              await api('/groups/' + encodeURIComponent(gid) + '/invite', { method: 'POST', body: { members: ids } });
              toast('已拉进群');
            } else {
              const name = ($('#soc-gname').value || '').trim();
              if (!name) return toast('先给群起个名字', true);
              await api('/groups', { method: 'POST', body: { name: name, members: ids } });
              toast('群已创建');
            }
            closeModal();
            return scheduleRefresh();
          }

          case 'leave-group': {
            if (!confirm('确定退出这个群吗？')) return;
            await api('/groups/' + encodeURIComponent(el.dataset.id) + '/leave', { method: 'POST' });
            S.active = null; S.msgs = [];
            toast('已退出群');
            return scheduleRefresh();
          }

          case 'remove-friend': {
            if (!confirm('确定删除这个好友吗？')) return;
            await api('/friends/remove', { method: 'POST', body: { id: el.dataset.id } });
            S.active = null; S.msgs = [];
            toast('已删除好友');
            return scheduleRefresh();
          }

          case 'send': return sendText();

          case 'share-schedule': return shareSchedule();
          case 'share-course': return shareCourses();
          case 'share-dorm': return shareDorm();
          case 'share-life': return shareLife();
          case 'share-image': return pickFile('image');
          case 'share-file': return pickFile('file');

          case 'import-dorm': {
            const m = S.msgs.find(x => x.id === el.dataset.id);
            if (m) importDorm(m);
            return;
          }
          case 'import-life': {
            const m = S.msgs.find(x => x.id === el.dataset.id);
            if (m) importLife(m);
            return;
          }

          case 'import-course': {
            const m = S.msgs.find(x => x.id === el.dataset.id);
            if (m) importCourses(m);
            return;
          }
          case 'import-schedule': {
            const m = S.msgs.find(x => x.id === el.dataset.id);
            if (m) importSchedule(m);
            return;
          }
          case 'save-file': {
            const m = S.msgs.find(x => x.id === el.dataset.id);
            if (m) saveFile(m);
            return;
          }
        }
      } catch (err) {
        toast(err.message, true);
      }
    });

    panel.addEventListener('keydown', e => {
      if (e.target.id === 'soc-q' && e.key === 'Enter') { e.preventDefault(); doSearch(); }
      if (e.target.id === 'soc-text') {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); }
      }
      if (e.target.id === 'soc-auth-err') return;
    });

    panel.addEventListener('input', e => {
      if (e.target.id !== 'soc-text' || !S.active) return;
      const now = Date.now();
      if (now - S.lastTypingAt < 2500) return;
      S.lastTypingAt = now;
      api('/typing', { method: 'POST', body: { conv: S.active } }).catch(() => { });
    });

    // 进入「社交」标签时清除红点
    document.querySelectorAll('.nav-btn').forEach(b => {
      b.addEventListener('click', () => {
        if (b.id === 'nav-social' && S.active) markRead(S.active);
      });
    });
  }

  /* ---------------------------- 启动 ---------------------------- */

  async function enterApp() {
    try { await refreshBase(); } catch (e) { return renderOffline(e.message); }
    renderShell();
    renderAll();
    connectStream();
    gotoTab('社交');                    // 登录/注册成功后直接进入社交页
    if (S.convs.length) openConv(S.convs[0].id);
  }

  function renderOffline(msg) {
    $('#social-panel').innerHTML = `
      <div class="soc-auth">
        <h2>⚠ 连不上社交服务器</h2>
        <p class="sub">${esc(msg)}</p>
        <div class="soc-hint" style="border:none;padding-top:0">
          1. 在项目文件夹里双击 <b>start.cmd</b>（会自动打开浏览器）<br>
          2. 或在此目录执行 <code>node server.js</code><br>
          3. 确认地址是 <b>http://127.0.0.1:8788</b>，不要用 file:// 直接打开<br>
          4. 日程、课表这些原有功能不受影响，仍可正常使用
        </div>
        <button data-act="reload" onclick="location.reload()" style="width:100%;margin-top:8px">重新连接</button>
      </div>`;
  }

  async function init() {
    bindEvents();
    S.token = localStorage.getItem(LS_TOKEN) || '';
    try { S.read = JSON.parse(localStorage.getItem(LS_READ) || '{}'); } catch (e) { S.read = {}; }

    if (!S.token) return renderAuth('login');

    try {
      const d = await api('/bootstrap');
      S.me = d.user; S.friends = d.friends || []; S.groups = d.groups || [];
      S.requests = d.requests || []; S.online = new Set(d.online || []);
      await refreshConvs();
      renderShell();
      renderAll();
      connectStream();
      if (S.convs.length) openConv(S.convs[0].id);
    } catch (e) {
      if (/登录|过期/.test(e.message)) { localStorage.removeItem(LS_TOKEN); return renderAuth('login'); }
      renderOffline(e.message);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // 供 index.html 的 switchTab 调用：切到社交时刷新未读
  window.SocialRefresh = function () { updateNavBadge(); };
})();
