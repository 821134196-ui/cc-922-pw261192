/* 告警归因台 · UI 层（零依赖，直接操作 DOM/SVG） */
/* global Correlator */
(function () {
  'use strict';

  const TOPO = Correlator.TOPO;
  const $ = s => document.querySelector(s);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  let engine = newEngine();
  let selected = 'svc-user';
  let seenNotifId = 0;
  let autoTimer = null;
  let scenarioTimer = null;

  function newEngine() {
    return Correlator.createEngine({
      window: Math.max(1, +$('#cfgWindow').value || 6),
      quiet: Math.max(1, +$('#cfgQuiet').value || 3),
    });
  }

  /* ================= 拓扑图 ================= */
  function renderTopo() {
    const st = engine.state;
    const firing = {};
    st.alerts.forEach(a => {
      if (a.status === 'firing') firing[a.service] = (firing[a.service] || 0) + 1;
    });
    const open = st.incidents.filter(i => i.status === 'open');
    const rootOf = {}, memberOf = {}, incOfSvc = {};
    open.forEach(inc => {
      new Set(inc.alertIds.map(id => st.alerts[id - 1].service)).forEach(s => {
        incOfSvc[s] = inc.id;
        if (s === inc.root) rootOf[s] = inc; else memberOf[s] = inc;
      });
    });
    const pos = {};
    TOPO.services.forEach(s => { pos[s.id] = s; });

    // 机房框
    let roomsSvg = '';
    TOPO.rooms.forEach(r => {
      const ms = TOPO.services.filter(s => s.room === r.id);
      const xs = ms.map(m => m.x), ys = ms.map(m => m.y);
      const x0 = Math.min(...xs) - 78, x1 = Math.max(...xs) + 78;
      const y0 = Math.min(...ys) - 58, y1 = Math.max(...ys) + 66;
      roomsSvg += `<rect class="room" x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" rx="14"/>` +
                  `<text class="room-label" x="${x0 + 14}" y="${y0 + 24}">${esc(r.name)}</text>`;
    });

    // 依赖边（同事件的边高亮，展示传播链）
    let edgesSvg = '';
    TOPO.deps.forEach(([d, u]) => {
      const a = pos[d], b = pos[u];
      const hot = incOfSvc[d] && incOfSvc[d] === incOfSvc[u];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const x1 = a.x + dx / len * 27, y1 = a.y + dy / len * 27;
      const x2 = b.x - dx / len * 31, y2 = b.y - dy / len * 31;
      edgesSvg += `<line class="edge${hot ? ' hot' : ''}" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" ` +
                  `x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" marker-end="url(#${hot ? 'arrowHot' : 'arrow'})"/>`;
    });

    // 节点
    let nodesSvg = '';
    TOPO.services.forEach(s => {
      const f = firing[s.id] || 0;
      const isRoot = !!rootOf[s.id];
      const isMember = !!memberOf[s.id];
      const cls = f ? 'firing' : (isRoot || isMember) ? 'affected' : 'ok';
      const icon = f ? '✖' : (isRoot || isMember) ? '⚠' : '✓';
      let badge = '';
      if (isRoot) {
        const tentative = rootOf[s.id].notifiedAt == null;
        const label = tentative ? '👑 暂定根因' : '👑 根因';
        const w = tentative ? 96 : 68;
        badge = `<g class="badge${tentative ? ' tentative' : ''}" transform="translate(${-w / 2},-54)">` +
                `<rect width="${w}" height="20" rx="10"/><text x="${w / 2}" y="14">${label}</text></g>`;
      }
      nodesSvg +=
        `<g class="node ${cls}" data-svc="${s.id}" transform="translate(${s.x},${s.y})">` +
          (f ? '<circle class="pulse" r="26"/>' : '') +
          (selected === s.id ? '<circle class="selring" r="33"/>' : '') +
          `<circle class="disc" r="24"/>` +
          `<text class="nic" y="6">${icon}</text>` +
          (f > 1 ? `<text class="count" x="18" y="26">×${f}</text>` : '') +
          `<text class="nlabel" y="47">${esc(s.name)}</text>` +
          badge +
        `</g>`;
    });

    $('#topo').innerHTML =
      `<defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="#383835"/>
        </marker>
        <marker id="arrowHot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="#ec835a"/>
        </marker>
      </defs>` + roomsSvg + edgesSvg + nodesSvg;
  }

  /* ================= 事件卡片 ================= */
  function renderIncidents() {
    const st = engine.state;
    const openN = st.incidents.filter(i => i.status === 'open').length;
    $('#incCount').textContent = st.incidents.length
      ? `共 ${st.incidents.length} 个 · 开放 ${openN}` : '';
    if (!st.incidents.length) {
      $('#incidents').innerHTML = '<div class="empty">暂无事件<br>从下方选择服务，注入一条告警开始</div>';
      return;
    }
    $('#incidents').innerHTML = st.incidents.slice().reverse().map(inc => {
      const alerts = inc.alertIds.map(id => st.alerts[id - 1]);
      const services = [...new Set(alerts.map(a => a.service))];
      const pill = inc.status === 'resolved'
        ? '<span class="pill p-good">✅ 已恢复</span>'
        : inc.notifiedAt != null
          ? '<span class="pill p-serious">📢 已确认 · 通知已发</span>'
          : '<span class="pill p-warning">⏳ 聚合中 · 待确认</span>';
      const quietLeft = inc.status === 'open' && inc.notifiedAt == null
        ? Math.max(0, engine.opts.quiet - (st.tick - inc.lastChangeAt)) : null;
      const meta = [
        `t${inc.createdAt} 起`,
        inc.status === 'resolved' ? `t${inc.resolvedAt} 恢复` : null,
        inc.notifiedAt != null ? `通知 @t${inc.notifiedAt}` : null,
        quietLeft != null ? (quietLeft > 0 ? `再静默 ${quietLeft}t 发通知` : '即将通知') : null,
      ].filter(Boolean).join(' · ');

      const hist = inc.rootHistory.map(h => h.from == null
        ? `t${h.ts} ${esc(engine.name(h.to))}（暂定）`
        : `t${h.ts} 上溯 → ${esc(engine.name(h.to))}`
      ).join('　');

      const chips = alerts.map(a =>
        `<span class="chip ${a.status}" title="${esc(a.msg)}">` +
        `<span class="ic">${a.status === 'firing' ? '✖' : '✓'}</span> ` +
        `${esc(engine.name(a.service))}<span class="t">@t${a.ts}` +
        (a.status === 'resolved' ? `→t${a.resolvedAt}` : '') + `</span></span>`
      ).join('');

      const paths = inc.status === 'open'
        ? services.filter(s => s !== inc.root).map(s => {
            const p = engine.path(s, inc.root);
            return p ? `<div class="path">└ ${p.map(id => esc(engine.name(id))).join(' ← ')}</div>` : '';
          }).join('')
        : '';

      return `<div class="inc ${inc.status}">
        <div class="inc-head"><b>事件 #${inc.id}</b>${pill}<span class="meta">${meta}</span></div>
        <div class="root-line">根因 <b>${esc(engine.name(inc.root))}</b><span class="rh">${hist}</span></div>
        <div class="chips">${chips}</div>
        ${paths ? `<div class="paths">${paths}</div>` : ''}
      </div>`;
    }).join('');
  }

  /* ================= 通知 ================= */
  const NOTIF_ICON = { confirmed: '📢', 'root-changed': '🔁', expanded: '➕', recovered: '✅' };
  function renderNotifications() {
    const st = engine.state;
    if (!st.notifications.length) {
      $('#notifications').innerHTML =
        '<div class="empty">暂无通知<br>事件静默期满、归属变更、影响扩大或恢复时产生</div>';
      return;
    }
    $('#notifications').innerHTML = st.notifications.slice().reverse().map(n =>
      `<div class="notif k-${n.kind}${n.id > seenNotifId ? ' fresh' : ''}">
        <span class="ni">${NOTIF_ICON[n.kind] || '📣'}</span>
        <span>${esc(n.text)}</span>
        <span class="nt">t${n.ts}</span>
      </div>`
    ).join('');
    seenNotifId = st.notifications[st.notifications.length - 1].id;
  }

  /* ================= 日志 ================= */
  function renderLog() {
    const el = $('#log');
    el.innerHTML = engine.state.log.map(l =>
      `<div class="logline"><span class="lt">t${l.ts}</span>${esc(l.text)}</div>`
    ).join('');
    el.scrollTop = el.scrollHeight;
  }

  /* ================= 顶栏 ================= */
  function renderHeader() {
    const st = engine.state;
    $('#tick').textContent = st.tick;
    $('#statAlerts').textContent = st.alerts.filter(a => a.status === 'firing').length;
    $('#statIncidents').textContent = st.incidents.filter(i => i.status === 'open').length;
    $('#statNotifs').textContent = st.notifications.length;
  }

  function render() {
    renderHeader();
    renderTopo();
    renderIncidents();
    renderNotifications();
    renderLog();
  }

  /* ================= 演示场景 ================= */
  const SCENARIOS = {
    1: [
      { do: 'note', text: '场景①：用户服务、网关先报警（下游先报），真正的根因用户库稍后抵达 —— 观察归属如何变更' },
      { do: 'inject', s: 'svc-user' },
      { do: 'inject', s: 'gateway' },
      { do: 'advance', n: 3 },
      { do: 'note', text: '确认通知已按当前证据发出（根因=用户服务）。现在上游证据抵达…' },
      { do: 'inject', s: 'db-user' },
      { do: 'inject', s: 'web' },
      { do: 'advance', n: 1 },
      { do: 'resolve', s: 'db-user' },
      { do: 'resolve', s: 'svc-user' },
      { do: 'resolve', s: 'gateway' },
      { do: 'resolve', s: 'web' },
      { do: 'note', text: '场景①结束：通知序列 = 确认 → 归属变更 → 影响扩大 → 恢复' },
    ],
    2: [
      { do: 'note', text: '场景②：机房B 的订单库与缓存同时故障 —— 二者无依赖路径，必须保持两个独立事件' },
      { do: 'inject', s: 'db-order' },
      { do: 'inject', s: 'cache' },
      { do: 'advance', n: 3 },
      { do: 'note', text: '两条确认通知 = 两个独立事件。若按「同机房 + 同时间窗」粗暴合并，这里只会有一条' },
      { do: 'inject', s: 'svc-order' },
      { do: 'note', text: '订单服务与两个事件都有依赖路径：按规则并入其一（见日志），不横向合并' },
      { do: 'resolve', s: 'db-order' },
      { do: 'resolve', s: 'svc-order' },
      { do: 'resolve', s: 'cache' },
      { do: 'note', text: '场景②结束：同机房 ≠ 同事件，关联只认依赖图' },
    ],
    3: [
      { do: 'note', text: '场景③：用户库故障引发级联 —— 上游先报，下游依次告警，全程单事件' },
      { do: 'inject', s: 'db-user' },
      { do: 'inject', s: 'svc-user' },
      { do: 'inject', s: 'gateway' },
      { do: 'inject', s: 'web' },
      { do: 'advance', n: 3 },
      { do: 'resolveAll' },
      { do: 'note', text: '场景③结束：4 条告警 → 1 个事件 → 1 条确认通知 + 1 条恢复通知' },
    ],
  };

  function execStep(st) {
    switch (st.do) {
      case 'inject':     engine.inject(st.s); break;
      case 'advance':    engine.advance(st.n || 1); break;
      case 'resolve':    engine.resolve(st.s); break;
      case 'resolveAll': engine.resolveAll(); break;
      case 'note':       engine.note(st.text); break;
    }
  }

  function runScenario(n) {
    if (scenarioTimer) return;
    const steps = SCENARIOS[n];
    let i = 0;
    setScenarioButtons(true);
    scenarioTimer = setInterval(() => {
      if (i >= steps.length) {
        clearInterval(scenarioTimer);
        scenarioTimer = null;
        setScenarioButtons(false);
        return;
      }
      execStep(steps[i++]);
      render();
    }, 850);
  }

  function setScenarioButtons(disabled) {
    document.querySelectorAll('[data-scn]').forEach(b => { b.disabled = disabled; });
  }

  /* ================= 控件 ================= */
  function buildServiceSelect() {
    $('#svcSelect').innerHTML = TOPO.rooms.map(r =>
      `<optgroup label="${esc(r.name)}">` +
      TOPO.services.filter(s => s.room === r.id).map(s =>
        `<option value="${s.id}"${s.id === selected ? ' selected' : ''}>${esc(s.name)}（${s.id}）</option>`
      ).join('') +
      `</optgroup>`
    ).join('');
  }

  function syncMsgPlaceholder() {
    $('#msgInput').placeholder = '告警内容（留空用默认：' + engine.defaultMsg(selected) + '）';
  }

  function bind() {
    $('#topo').addEventListener('click', e => {
      const g = e.target.closest('.node');
      if (!g) return;
      selected = g.dataset.svc;
      $('#svcSelect').value = selected;
      syncMsgPlaceholder();
      render();
    });
    $('#svcSelect').addEventListener('change', e => {
      selected = e.target.value;
      syncMsgPlaceholder();
      render();
    });
    $('#btnInject').addEventListener('click', () => {
      const msg = $('#msgInput').value.trim();
      engine.inject(selected, msg || undefined);
      $('#msgInput').value = '';
      render();
    });
    $('#btnResolve').addEventListener('click', () => { engine.resolve(selected); render(); });
    $('#btnResolveAll').addEventListener('click', () => { engine.resolveAll(); render(); });
    $('#adv1').addEventListener('click', () => { engine.advance(1); render(); });
    $('#adv3').addEventListener('click', () => { engine.advance(3); render(); });
    $('#auto').addEventListener('change', e => {
      if (e.target.checked) {
        autoTimer = setInterval(() => { engine.advance(1); render(); }, 1000);
      } else {
        clearInterval(autoTimer);
        autoTimer = null;
      }
    });
    $('#cfgWindow').addEventListener('change', e =>
      engine.setOptions({ window: Math.max(1, +e.target.value || 6) }));
    $('#cfgQuiet').addEventListener('change', e =>
      engine.setOptions({ quiet: Math.max(1, +e.target.value || 3) }));
    $('#reset').addEventListener('click', () => {
      if (scenarioTimer) { clearInterval(scenarioTimer); scenarioTimer = null; setScenarioButtons(false); }
      engine = newEngine();
      seenNotifId = 0;
      render();
    });
    document.querySelectorAll('[data-scn]').forEach(b =>
      b.addEventListener('click', () => runScenario(+b.dataset.scn)));
  }

  buildServiceSelect();
  syncMsgPlaceholder();
  bind();
  render();
})();
