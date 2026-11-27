/* 引擎规则测试：node test.js */
'use strict';
const C = require('./engine.js');

let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('  ✓ ' + label); }
  else { failures++; console.error('  ✗ ' + label); }
}
function eq(actual, expected, label) {
  ok(actual === expected, `${label}（期望 ${expected}，实际 ${actual}）`);
}
function section(t) { console.log('\n■ ' + t); }

/* 1. 下游先报 → 暂定成组 → 上游证据抵达 → 归属变更 */
section('场景1：下游先报，归属随后上溯');
{
  const e = C.createEngine({ window: 6, quiet: 3 });
  e.inject('svc-user');
  e.inject('gateway');
  eq(e.state.incidents.length, 1, '下游两条告警合成一个事件');
  eq(e.state.incidents[0].root, 'svc-user', '暂定根因为当前最上游（用户服务）');
  eq(e.state.notifications.length, 0, '静默期内不发通知');
  e.advance(3);
  eq(e.state.notifications.length, 1, '静默期满发出确认通知');
  eq(e.state.notifications[0].kind, 'confirmed', '首条通知为确认通知');
  ok(e.state.notifications[0].text.includes('用户服务'), '确认通知根因为用户服务');
  e.inject('db-user');
  eq(e.state.incidents[0].root, 'db-user', '上游证据抵达 → 归属变更为用户库');
  eq(e.state.notifications.length, 2, '归属变更即时推送');
  eq(e.state.notifications[1].kind, 'root-changed', '第二条通知为归属变更');
  e.inject('web');
  eq(e.state.notifications[2].kind, 'expanded', '新成员加入已通知事件 → 影响扩大通知');
  ['db-user', 'svc-user', 'gateway', 'web'].forEach(s => e.resolve(s));
  eq(e.state.incidents[0].status, 'resolved', '全部解除后事件关闭');
  eq(e.state.notifications[3].kind, 'recovered', '发出恢复通知');
}

/* 2. 同机房两个独立故障不得合并 */
section('场景2：同机房双故障 → 保持独立');
{
  const e = C.createEngine({ window: 6, quiet: 3 });
  e.inject('db-order');
  e.inject('cache'); // 同在机房B，但无依赖路径
  eq(e.state.incidents.length, 2, '同机房无依赖路径 → 两个独立事件');
  e.advance(3);
  eq(e.state.notifications.length, 2, '发出两条独立确认通知（而非一条合并通知）');
  e.inject('svc-order'); // 与两者都有依赖路径
  eq(e.state.incidents.length, 2, '共同下游告警不横向合并事件');
  const two = e.state.incidents.find(i => i.alertIds.length === 2);
  eq(two && two.id, 1, '订单服务按规则并入订单库事件');
  e.resolve('db-order');
  eq(e.state.incidents[0].status, 'open', '订单服务仍告警 → 事件不关闭');
  e.resolve('svc-order');
  eq(e.state.incidents[0].status, 'resolved', '全部解除 → 事件关闭');
}

/* 3. 级联风暴 → 全程单事件 */
section('场景3：级联风暴 → 单事件单通知');
{
  const e = C.createEngine({ window: 6, quiet: 3 });
  ['db-user', 'svc-user', 'gateway', 'web'].forEach(s => e.inject(s));
  eq(e.state.incidents.length, 1, '级联告警全程单事件');
  eq(e.state.incidents[0].root, 'db-user', '根因始终为最上游的用户库');
  e.advance(3);
  eq(e.state.notifications.length, 1, '只发一条确认通知');
  e.resolveAll();
  eq(e.state.notifications.length, 2, '解除后追加恢复通知');
  eq(e.state.notifications[1].kind, 'recovered', '恢复通知');
}

/* 4. 时间窗：超出窗口的关联告警另起事件 */
section('规则：关联时间窗');
{
  const e = C.createEngine({ window: 2, quiet: 1 });
  e.inject('svc-user');
  e.advance(5);
  e.inject('gateway');
  eq(e.state.incidents.length, 2, '超出关联窗口 → 另起新事件');
}

/* 5. 未确认即恢复 → 静默关闭，不产生任何通知 */
section('规则：未通知事件静默关闭');
{
  const e = C.createEngine({ window: 6, quiet: 5 });
  e.inject('cache');
  e.resolve('cache');
  eq(e.state.incidents[0].status, 'resolved', '事件关闭');
  eq(e.state.notifications.length, 0, '未确认即恢复 → 零通知');
}

/* 6. 重复告警并入原事件，且不重复发扩大通知 */
section('规则：同服务重复告警');
{
  const e = C.createEngine({ window: 6, quiet: 3 });
  e.inject('mq');
  e.inject('mq');
  eq(e.state.incidents.length, 1, '同服务重复告警并入同一事件');
  eq(e.state.incidents[0].alertIds.length, 2, '两条告警都记录在案');
  e.advance(3);
  e.inject('mq');
  eq(e.state.notifications.length, 2, '确认 + 追加告警通知');
  ok(e.state.notifications[1].text.includes('追加'), '已通知事件的重复告警 → 追加通知');
}

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
