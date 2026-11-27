/*
 * 告警归因引擎（纯逻辑，零外部依赖）
 * 同时支持浏览器（window.Correlator）与 Node（require('./engine.js')）。
 *
 * 核心规则：
 *  1. 关联只认「服务依赖图 + 抵达时间窗」，不认机房/标签等表面相似性。
 *  2. 告警与某开放事件的任一成员存在依赖路径（任一方向、含传递）且在时间窗内 → 并入该事件。
 *  3. 下游先报警时先暂定成组，根因 = 当前最上游者；更上游的证据抵达 → 归属变更（上溯）。
 *  4. 无依赖路径的两个故障（哪怕同机房、同时间窗）绝不合并。
 *  5. 通知：新事件需静默期满才发确认通知；已通知事件的归属变更/影响扩大即时推送；全部解除发恢复通知。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.Correlator = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /* ---------------- 服务拓扑 ---------------- */
  const TOPO = {
    rooms: [
      { id: 'A', name: '机房A' },
      { id: 'B', name: '机房B' },
      { id: 'C', name: '机房C' },
    ],
    services: [
      { id: 'web',       name: 'Web 前端',    room: 'A', x: 510, y: 90  },
      { id: 'gateway',   name: 'API 网关',    room: 'A', x: 510, y: 210 },
      { id: 'svc-user',  name: '用户服务',    room: 'A', x: 330, y: 330 },
      { id: 'svc-order', name: '订单服务',    room: 'A', x: 560, y: 330 },
      { id: 'worker',    name: '异步 Worker', room: 'C', x: 850, y: 330 },
      { id: 'db-user',   name: '用户库',      room: 'B', x: 240, y: 500 },
      { id: 'db-order',  name: '订单库',      room: 'B', x: 430, y: 500 },
      { id: 'cache',     name: '缓存',        room: 'B', x: 600, y: 500 },
      { id: 'mq',        name: '消息队列',    room: 'B', x: 790, y: 500 },
    ],
    // [下游, 上游]：下游 依赖 上游
    deps: [
      ['web', 'gateway'],
      ['gateway', 'svc-user'],
      ['gateway', 'svc-order'],
      ['svc-user', 'db-user'],
      ['svc-order', 'db-order'],
      ['svc-order', 'cache'],
      ['worker', 'mq'],
      ['worker', 'db-order'],
    ],
  };

  const DEFAULT_MSG = {
    'web':       '页面加载超时率升至 12%',
    'gateway':   '5xx 比例升至 8%',
    'svc-user':  'P99 延迟 2.3s',
    'svc-order': '下单失败率 15%',
    'worker':    '任务积压 1.2 万',
    'db-user':   '连接数打满，慢查询 340/分',
    'db-order':  '磁盘 IO 饱和，写入阻塞',
    'cache':     '命中率跌至 41%',
    'mq':        '消费滞后 8 万条',
  };

  /* ---------------- 图关系 ---------------- */
  // direct[down] = [直接上游...]；up[s] = s 的全部传递上游（含间接）
  function buildRelations() {
    const direct = {};
    TOPO.services.forEach(s => { direct[s.id] = []; });
    TOPO.deps.forEach(([down, up]) => { direct[down].push(up); });
    const up = {};
    TOPO.services.forEach(s => {
      const seen = new Set();
      const stack = direct[s.id].slice();
      while (stack.length) {
        const cur = stack.pop();
        if (seen.has(cur)) continue;
        seen.add(cur);
        (direct[cur] || []).forEach(n => stack.push(n));
      }
      up[s.id] = seen;
    });
    return { direct, up };
  }

  // down → up 的最短依赖跳数；不可达返回 Infinity
  function depDistance(direct, from, to) {
    if (from === to) return 0;
    const seen = new Set([from]);
    let frontier = [from];
    let d = 0;
    while (frontier.length) {
      d++;
      const next = [];
      for (const cur of frontier) {
        for (const n of direct[cur] || []) {
          if (n === to) return d;
          if (!seen.has(n)) { seen.add(n); next.push(n); }
        }
      }
      frontier = next;
    }
    return Infinity;
  }

  /* ---------------- 引擎 ---------------- */
  function createEngine(options) {
    const opts = Object.assign({ window: 6, quiet: 3 }, options);
    const rel = buildRelations();
    const names = {};
    TOPO.services.forEach(s => { names[s.id] = s.name; });

    const state = {
      tick: 0,
      alerts: [],        // {id, service, msg, ts, status:'firing'|'resolved', resolvedAt}
      incidents: [],     // {id, alertIds, root, createdAt, lastChangeAt, status, notifiedAt, resolvedAt, rootHistory}
      notifications: [], // {id, ts, kind, incidentId, text}
      log: [],           // {ts, text}
    };
    let alertSeq = 0, incSeq = 0, notifSeq = 0;

    const name = id => names[id] || id;
    // 依赖路径（任一方向、含传递）即“相关”；同一服务当然相关
    const related = (a, b) => a === b || rel.up[a].has(b) || rel.up[b].has(a);
    // upSvc 是否为 downSvc 的上游
    const isUpstreamOf = (upSvc, downSvc) => rel.up[downSvc].has(upSvc);

    function logline(text) { state.log.push({ ts: state.tick, text }); }

    function notify(kind, incident, text) {
      state.notifications.push({ id: ++notifSeq, ts: state.tick, kind, incidentId: incident.id, text });
    }

    function alertById(id) { return state.alerts[id - 1]; }

    function incServices(inc) {
      const set = new Set();
      inc.alertIds.forEach(id => set.add(alertById(id).service));
      return [...set];
    }

    function newIncident(rootSvc) {
      const inc = {
        id: ++incSeq,
        alertIds: [],
        root: rootSvc,
        createdAt: state.tick,
        lastChangeAt: state.tick,
        status: 'open',
        notifiedAt: null,
        resolvedAt: null,
        rootHistory: [{ ts: state.tick, from: null, to: rootSvc, reason: '首个告警，暂定根因' }],
      };
      state.incidents.push(inc);
      return inc;
    }

    /* 注入一条告警 */
    function inject(service, msg) {
      if (!names[service]) throw new Error('未知服务: ' + service);
      const alert = {
        id: ++alertSeq,
        service,
        msg: msg || DEFAULT_MSG[service] || '指标异常',
        ts: state.tick,
        status: 'firing',
        resolvedAt: null,
      };
      state.alerts.push(alert);
      logline(`⚠ 「${name(service)}」告警抵达：${alert.msg}`);

      // 候选事件：开放中 + 时间窗内 + 任一成员与本告警存在依赖路径
      const cands = state.incidents.filter(inc =>
        inc.status === 'open' &&
        state.tick - inc.lastChangeAt <= opts.window &&
        incServices(inc).some(m => related(m, service))
      );

      if (!cands.length) {
        const inc = newIncident(service);
        inc.alertIds.push(alert.id);
        const sameRoom = TOPO.services.find(s => s.id === service).room;
        const roomName = (TOPO.rooms.find(r => r.id === sameRoom) || {}).name || sameRoom;
        const ignored = state.incidents.filter(i => i.status === 'open' && i.id !== inc.id);
        if (ignored.length) {
          logline(`→ 与事件 ${ignored.map(i => '#' + i.id).join('、')} 无依赖路径（即便同处${roomName}也不合并），新建事件 #${inc.id}，暂定根因「${name(service)}」`);
        } else {
          logline(`→ 时间窗内无关联事件，新建事件 #${inc.id}，暂定根因「${name(service)}」（允许后续上游证据上溯）`);
        }
        return alert;
      }

      // 排名：根因能解释本告警（根因在其上游）优先 → 依赖距离近优先 → 最近活动优先 → id 小优先
      const scored = cands.map(inc => {
        const explained = isUpstreamOf(inc.root, service) ? 1 : 0;
        let dist = Infinity;
        incServices(inc).forEach(m => {
          dist = Math.min(dist, depDistance(rel.direct, m, service), depDistance(rel.direct, service, m));
        });
        return { inc, explained, dist };
      });
      scored.sort((a, b) =>
        b.explained - a.explained ||
        a.dist - b.dist ||
        b.inc.lastChangeAt - a.inc.lastChangeAt ||
        a.inc.id - b.inc.id
      );
      const winner = scored[0].inc;
      if (scored.length > 1) {
        logline(`→ 事件 ${scored.slice(1).map(s => '#' + s.inc.id).join('、')} 同样存在依赖路径，按「根因可解释 + 距离最近」只并入事件 #${winner.id}，不横向合并`);
      }

      const before = new Set(incServices(winner));
      winner.alertIds.push(alert.id);
      winner.lastChangeAt = state.tick;

      if (isUpstreamOf(service, winner.root)) {
        // 更上游的证据抵达 → 归属变更
        const from = winner.root;
        winner.root = service;
        winner.rootHistory.push({ ts: state.tick, from, to: service, reason: '更上游告警证据抵达' });
        logline(`→ 「${name(service)}」位于当前根因「${name(from)}」的上游 → 归属变更，根因上溯`);
        if (winner.notifiedAt != null) {
          notify('root-changed', winner,
            `事件 #${winner.id} 归属变更：根因由「${name(from)}」上溯为「${name(service)}」（更上游证据抵达）`);
        }
      } else {
        logline(`→ 可由事件 #${winner.id} 根因「${name(winner.root)}」沿依赖链解释，并入该事件`);
        if (winner.notifiedAt != null) {
          const n = incServices(winner).length;
          notify('expanded', winner, before.has(service)
            ? `事件 #${winner.id} 追加告警：「${name(service)}」（仍影响 ${n} 个服务）`
            : `事件 #${winner.id} 影响扩大：「${name(service)}」加入（当前影响 ${n} 个服务）`);
        }
      }
      return alert;
    }

    /* 解除某服务的故障：其全部活动告警恢复 */
    function resolve(service) {
      const firing = state.alerts.filter(a => a.service === service && a.status === 'firing');
      if (!firing.length) {
        logline(`「${name(service)}」当前无活动告警，无需解除`);
        return 0;
      }
      firing.forEach(a => { a.status = 'resolved'; a.resolvedAt = state.tick; });
      logline(`✔ 「${name(service)}」故障解除，${firing.length} 条告警恢复`);

      const touched = new Set();
      firing.forEach(a => {
        const inc = state.incidents.find(i => i.alertIds.includes(a.id));
        if (inc) touched.add(inc);
      });
      touched.forEach(inc => {
        if (inc.status !== 'open') return;
        const allResolved = inc.alertIds.every(id => alertById(id).status === 'resolved');
        if (allResolved) {
          inc.status = 'resolved';
          inc.resolvedAt = state.tick;
          logline(`→ 事件 #${inc.id} 全部告警解除，事件关闭`);
          if (inc.notifiedAt != null) {
            notify('recovered', inc,
              `事件 #${inc.id} 已恢复：根因「${name(inc.root)}」及全部影响告警解除`);
          }
        }
      });
      return firing.length;
    }

    /* 解除所有服务的故障 */
    function resolveAll() {
      const svcs = [...new Set(state.alerts.filter(a => a.status === 'firing').map(a => a.service))];
      svcs.forEach(s => resolve(s));
      return svcs.length;
    }

    /* 推进时间：静默期满的开放事件发出确认通知 */
    function advance(n) {
      n = n || 1;
      for (let i = 0; i < n; i++) {
        state.tick++;
        state.incidents.forEach(inc => {
          if (inc.status === 'open' && inc.notifiedAt == null &&
              state.tick - inc.lastChangeAt >= opts.quiet) {
            inc.notifiedAt = state.tick;
            const svcs = incServices(inc);
            notify('confirmed', inc,
              `事件 #${inc.id} 确认通知：根因「${name(inc.root)}」，影响 ${svcs.length} 个服务 / ${inc.alertIds.length} 条告警（静默 ${opts.quiet} tick 无新证据）`);
            logline(`→ 事件 #${inc.id} 静默期满（${opts.quiet} tick 无变化），发出确认通知，根因「${name(inc.root)}」`);
          }
        });
      }
    }

    /* 场景旁白 */
    function note(text) { logline('🎬 ' + text); }

    /* down → up 的最短依赖链（用于界面展示影响路径），不可达返回 null */
    function path(down, up) {
      if (down === up) return [down];
      const prev = { [down]: null };
      const queue = [down];
      while (queue.length) {
        const cur = queue.shift();
        for (const nx of rel.direct[cur] || []) {
          if (nx in prev) continue;
          prev[nx] = cur;
          if (nx === up) {
            const p = [up];
            let c = cur;
            while (c) { p.unshift(c); c = prev[c]; }
            return p;
          }
          queue.push(nx);
        }
      }
      return null;
    }

    return {
      state,
      opts,
      TOPO,
      name,
      defaultMsg: s => DEFAULT_MSG[s] || '指标异常',
      inject,
      resolve,
      resolveAll,
      advance,
      note,
      path,
      setOptions(o) { Object.assign(opts, o || {}); },
    };
  }

  return { TOPO, DEFAULT_MSG, createEngine };
});
