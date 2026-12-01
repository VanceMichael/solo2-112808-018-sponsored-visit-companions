import assert from 'node:assert/strict';
import { test } from 'node:test';

import { App } from '../src/app.mjs';
import { DomainError } from '../src/domain.mjs';

const samplesDir = new URL('../samples/', import.meta.url);
const loadApp = () => App.fromDir(samplesDir);

// 演练时间线（均为 +08:00 实际时点）
const T = {
  notice: '2026-12-18T10:20:00+08:00',
  at1030: '2026-12-18T10:30:00+08:00',
  at112530: '2026-12-18T11:25:30+08:00',
  at1127: '2026-12-18T11:27:00+08:00',
  at1129: '2026-12-18T11:29:00+08:00',
  noon: '2026-12-18T12:00:00+08:00',
  at1205: '2026-12-18T12:05:00+08:00',
  at1400: '2026-12-18T14:00:00+08:00',
};

function assertDomainError(fn, status, reason) {
  try {
    fn();
    assert.fail('应当抛出 DomainError');
  } catch (error) {
    assert.ok(error instanceof DomainError, `期望 DomainError，实际 ${error.constructor.name}`);
    assert.equal(error.status, status);
    if (reason) assert.ok(error.reasons.includes(reason), `reasons=${JSON.stringify(error.reasons)} 应含 ${reason}`);
  }
}

test('凭证状态按回执收到时点推进；作废后补传的入场不能复活凭证', async () => {
  const app = await loadApp();

  assert.equal(app.voucherState('PK1', T.at1030).state, 'entered');
  // E2 的 seen 回执 11:25 才收到，10:30 时 PK2 仍是已发凭证
  assert.equal(app.voucherState('PK2', T.at1030).state, 'issued');
  assert.equal(app.voucherState('PK2', T.at112530).state, 'seen');
  assert.equal(app.voucherState('PK2', T.at1127).state, 'erased');

  // 模拟闸机补传一条晚于作废确认的 entered
  const reply = app.addGateFact({
    pass_ref: 'PK2',
    device: 'N02',
    event: 'entered',
    observed_at: '2026-12-18T10:24:30+08:00',
    received_at: '2026-12-18T11:40:00+08:00',
  });
  assert.equal(reply.voucher.state, 'erased');
  assert.equal(reply.voucher.conflicts.length, 1);
  const later = app.voucherState('PK2', T.at1400);
  assert.equal(later.state, 'erased');
  assert.equal(later.conflicts[0].fact, 'E4');
  // seen 记录保留了可能已被使用的范围
  assert.equal(later.possibly_used[0].device, 'N02');
});

test('换约请求同时校验代理权限、适用资源与旧凭证状态', async () => {
  const app = await loadApp();

  // H1：F1 的授权窗口在 12-18T00:00 已结束，10:25 提出时无代理权限
  const h1 = app.evaluateChange('H1', T.at1030);
  assert.equal(h1.confirmable, false);
  assert.ok(h1.reasons.includes('delegate_not_authorized'));

  // H2：F2 有权限，但 10:26 时 W3 的唯一支持单元被 Visit66 占用，
  // 且 PK2 的闸机回执尚未收到（旧票状态不明）
  const h2AtRequest = app.evaluateChange('H2', '2026-12-18T10:26:00+08:00');
  assert.ok(h2AtRequest.reasons.includes('support_unavailable'));
  assert.ok(h2AtRequest.reasons.includes('old_voucher_pending'));

  // 11:27 作废回执已到，但 W3 仍满
  const h2Later = app.evaluateChange('H2', T.at1127);
  assert.deepEqual(h2Later.reasons, ['support_unavailable']);

  // H3：改到 W4（2 个支持单元、10 个普通席位），PK2 已于 11:26 作废
  const h3 = app.evaluateChange('H3', '2026-12-18T11:28:00+08:00');
  assert.deepEqual(h3.reasons, []);
  assert.equal(h3.confirmable, true);
});

test('确认换约生成新段新凭证，旧时段释放，同一旧段的其他请求失效', async () => {
  const app = await loadApp();

  // 确认前 W2 上的 V2 凭证已作废，名单中不再占用
  const w2Before = app.parkRoster('W2', T.at1129);
  assert.equal(w2Before.parties.length, 0);

  const result = app.confirmChange('H3', { at: T.at1129 });
  assert.equal(result.new_segment.capacity, 'W4');
  assert.equal(result.new_segment.seq, 2);
  assert.match(result.new_segment.pass_ref, /^PK\d+$/);
  assert.notEqual(result.new_segment.pass_ref, 'PK2');

  // W4 原有 2 个支持单元、10 席位；新家庭为 1 受益人 + 1 照护 = 2 人、1 单元
  const w4 = app.parkRoster('W4', T.at1129);
  assert.equal(w4.units_free, 1);
  assert.equal(w4.seats_free, 8);
  assert.deepEqual(w4.parties.map((p) => p.pass_ref), [result.new_segment.pass_ref]);

  // 旧段已被取代：H2、H1 再确认都被拒绝
  assertDomainError(
    () => app.confirmChange('H2', { at: T.at1129 }),
    409,
    'segment_rebooked'
  );
  assertDomainError(
    () => app.confirmChange('H1', { at: T.at1129 }),
    409,
    'delegate_not_authorized'
  );
  // 重复确认
  assertDomainError(
    () => app.confirmChange('H3', { at: T.at1129 }),
    409,
    'already_confirmed'
  );
});

test('家庭视图按时间线给出下一步：选场次 → 等园区 → 换陪同；无变更则已办完', async () => {
  const app = await loadApp();

  // 10:30：电梯检修通告 + 支持方 unavailable，H2 指向已满的 W3 → 必须另选
  let view = app.familyVisit('Visit15', { delegate: 'F2', at: T.at1030 });
  assert.equal(view.started, true); // V1 已于 09:27 到场
  assert.equal(view.next_step, 'choose_session');
  const v2 = view.segments.find((s) => s.id === 'V2');
  assert.ok(v2.route_notices.some((n) => n.event === 'lift_closed'));
  assert.ok(v2.support_unfulfilled.some((c) => c.provider === 'MainCrew'));
  assert.deepEqual(
    v2.alternatives.map((a) => a.id),
    ['W4'] // W1 已开场、W3 支持单元满
  );
  const h1 = v2.requests.find((r) => r.id === 'H1');
  assert.equal(h1.status, 'rejected'); // F1 授权过期

  // 11:29：H3 可确认，等园区处理
  view = app.familyVisit('Visit15', { delegate: 'F2', at: T.at1129 });
  assert.equal(view.next_step, 'await_park');
  const h3 = view.segments.find((s) => s.id === 'V2').requests.find((r) => r.id === 'H3');
  assert.equal(h3.status, 'pending');
  assert.equal(h3.evaluation.confirmable, true);

  // 园区确认后：第二段落在 W4，访问已开访且剩余段手续齐备 → 只剩换陪同入口
  app.confirmChange('H3', { at: T.at1129 });
  view = app.familyVisit('Visit15', { delegate: 'F2', at: T.at1129 });
  assert.equal(view.next_step, 'change_companion');

  // Visit66：预约有效、无通告无请求、未开访 → 手续办完
  const other = app.familyVisit('Visit66', { delegate: 'F3', at: T.at1129 });
  assert.equal(other.next_step, 'done');
  assert.equal(other.started, false);
});

test('取消未完成段：已作废则立即释放；旧票状态不明时资源继续占用等回执', async () => {
  // 情形一：PK2 已在 11:26 确认作废，11:27 取消即释放
  const app1 = await loadApp();
  const canceled = app1.cancelSegment('V2', { delegate: 'F2', at: T.at1127 });
  assert.equal(canceled.release, 'released');
  const w2After = app1.parkRoster('W2', T.at1127);
  assert.equal(w2After.units_free, 1);

  // 情形二：10:00 取消时闸机尚无任何回执，旧票可能在离线名单
  const app2 = await loadApp();
  const early = app2.cancelSegment('V2', { delegate: 'F2', at: '2026-12-18T10:00:00+08:00' });
  assert.equal(early.release, 'pending_gate_receipt');
  const w2Held = app2.parkRoster('W2', '2026-12-18T10:01:00+08:00');
  assert.equal(w2Held.units_free, 0); // 同行人数与时段仍被占用
  assert.equal(w2Held.parties[0].release, 'pending_gate_receipt');

  // 园方确认作废后才重新放出
  const voided = app2.voidPass('PK2', { by: 'park', at: '2026-12-18T10:05:00+08:00' });
  assert.equal(voided.state, 'erased');
  assert.equal(voided.voided_via, 'admin');
  const w2Free = app2.parkRoster('W2', '2026-12-18T10:06:00+08:00');
  assert.equal(w2Free.units_free, 1);

  // 无代理权限不能取消
  assertDomainError(
    () => app2.cancelSegment('V1', { delegate: 'F1', at: T.at1030 }),
    403,
    'delegate_not_authorized'
  );
  // 已到场段不能取消
  assertDomainError(
    () => app1.cancelSegment('V1', { delegate: 'F2', at: T.at1127 }),
    409,
    'segment_already_entered'
  );
});

test('机构名额改派：未到场且旧凭证全作废才可改给同机构另一受益人', async () => {
  const app = await loadApp();

  // A8（Cedar/C41）首段已到场 → 不能改派，只能换照护人
  assertDomainError(
    () => app.reassignAward('A8', { by_agency: 'Cedar', to_beneficiary: 'C43', at: T.noon }),
    409,
    'visit_started'
  );

  // A9（Dahlia/C42）的 PK6 仍是有效凭证 → 旧凭证未全部作废
  assertDomainError(
    () => app.reassignAward('A9', { by_agency: 'Dahlia', to_beneficiary: 'C43', at: T.noon }),
    409,
    'vouchers_outstanding'
  );

  // 不能分给另一机构
  assertDomainError(
    () => app.reassignAward('A9', { by_agency: 'Cedar', to_beneficiary: 'C43', at: T.noon }),
    403,
    'cross_agency_forbidden'
  );

  // 闸机确认 PK6 作废后，Dahlia 可把当轮份额改给 C43
  app.addGateFact({
    pass_ref: 'PK6',
    device: 'N03',
    event: 'erased',
    observed_at: T.noon,
    received_at: T.noon,
  });
  const result = app.reassignAward('A9', {
    by_agency: 'Dahlia',
    to_beneficiary: 'C43',
    companions: 2,
    at: T.at1205,
  });
  assert.equal(result.new_award.agency, 'Dahlia');
  assert.equal(result.new_award.beneficiary, 'C43');
  assert.equal(result.new_award.visit_limit, 1);
  assert.equal(result.new_award.companions, 2);
  assert.equal(result.sponsor_terms.length, 1);
  assert.equal(result.sponsor_terms[0].folio, 'NPO-B');
  assert.equal(result.sponsor_terms[0].percent_first, 100);

  const agency = app.agency('Dahlia', T.at1205);
  const oldAward = agency.awards.find((a) => a.id === 'A9');
  assert.ok(oldAward.reasons.includes('already_reassigned'));
  assert.equal(oldAward.reassignable, false);
  const newAward = agency.awards.find((a) => a.id === result.new_award.id);
  assert.equal(newAward.reassignable, true);
  assert.deepEqual(newAward.folios, ['NPO-B']);
});

test('换照护人不重验受益人，但办理人必须当前有代理权限', async () => {
  const app = await loadApp();

  // F1 的授权窗口在访问当天零点结束，不能办理
  assertDomainError(
    () =>
      app.changeCompanion('Visit15', {
        by_delegate: 'F1',
        new_delegate: 'F9',
        at: T.at1030,
      }),
    403,
    'delegate_not_authorized'
  );

  // F2 当前有效（G2 窗口到 2027-02-01），可登记新照护人 F9
  const result = app.changeCompanion('Visit15', {
    by_delegate: 'F2',
    new_delegate: 'F9',
    at: T.noon,
  });
  assert.equal(result.guardian.id, 'G4');
  assert.equal(result.guardian.beneficiary, 'C41');
  assert.equal(result.guardian.delegate, 'F9');
  assert.equal(result.guardian.from, T.noon);
  assert.equal(result.guardian.to, '2027-02-01T00:00:00+08:00'); // 继承授权窗口结束

  // F9 自此可以查询该家庭的预约材料
  const view = app.familyVisit('Visit15', { delegate: 'F9', at: T.noon });
  assert.equal(view.beneficiary, 'C41');
});

test('赞助结算按实际到场段消耗份额，只含履约事实与所用支持、不含身份明细', async () => {
  const app = await loadApp();

  const settlement = app.settlement('NPO-A', T.at1127);
  const visit = settlement.visits.find((v) => v.visit === 'Visit15');
  assert.equal(visit.redeemed_after_first, true); // 核销在首段发生后
  assert.equal(visit.consumed_percent, 60); // 仅首段 60%
  const seg1 = visit.segments.find((s) => s.seq === 1);
  assert.equal(seg1.consumed_percent, 60);
  assert.deepEqual(seg1.support_delivered.map((d) => d.provider), ['VolunteerNorth']);
  const seg2 = visit.segments.find((s) => s.seq === 2);
  assert.equal(seg2.consumed_percent, 0); // 第二段未到场，40% 不消耗
  assert.deepEqual(seg2.support_unfulfilled.map((d) => d.provider), ['MainCrew']);

  // 结算报文不得出现受益人/代办人身份明细
  const raw = JSON.stringify(settlement);
  assert.ok(!raw.includes('C41'));
  assert.ok(!raw.includes('F2'));

  // 第二段改签到 W4 并实际到场后，按实际条件消耗剩余 40%；
  // 首段已消耗的 60% 不随取消/改约变成一笔全退。
  app.confirmChange('H3', { at: T.at1129 });
  const newPass = app.tables.visit_segments.find((s) => s.capacity === 'W4').pass_ref;
  app.addGateFact({
    pass_ref: newPass,
    device: 'N04',
    event: 'entered',
    observed_at: '2026-12-18T13:32:00+08:00',
    received_at: '2026-12-18T13:32:00+08:00',
  });
  const settled = app.settlement('NPO-A', T.at1400);
  assert.equal(
    settled.visits.find((v) => v.visit === 'Visit15').consumed_percent,
    100
  );

  // NPO-B 的 Visit66 尚未到场，100% 份额仍未消耗
  const b = app.settlement('NPO-B', T.at1400);
  assert.equal(b.visits[0].consumed_percent, 0);
  assert.equal(b.visits[0].redeemed_after_first, false);
});

test('园区名单与入场凭证只含入场和随行所需的最少资料', async () => {
  const app = await loadApp();

  const roster = app.parkRoster('W3', T.at1030);
  assert.equal(roster.units_free, 0); // 唯一支持单元被 Visit66 占用
  assert.equal(roster.seats_free, 9); // 12 - (1 受益人 + 2 照护)
  assert.deepEqual(roster.parties, [
    {
      visit: 'Visit66',
      seq: 1,
      pass_ref: 'PK6',
      party_size: 3,
      support: 'ramp',
      state: 'booked',
      release: 'held',
    },
  ]);

  const pass = app.parkPass('PK6', T.at1030);
  assert.deepEqual(Object.keys(pass).sort(), [
    'party_size',
    'pass_ref',
    'seq',
    'state',
    'starts_at',
    'support',
    'visit',
    'voucher_state',
    'route',
  ].sort());
  assert.equal(pass.party_size, 3);
  assert.ok(!JSON.stringify(pass).includes('C42'));
  assert.ok(!JSON.stringify(pass).includes('Dahlia'));
});

test('家庭材料按代理授权隔离：未授权同伴查不到他人材料', async () => {
  const app = await loadApp();

  // F3 是 C42 的代办，与 Visit15（C41）无关
  assertDomainError(
    () => app.familyVisit('Visit15', { delegate: 'F3', at: T.at1030 }),
    403,
    'delegate_not_authorized'
  );
  // F1 的授权窗口已过
  assertDomainError(
    () => app.familyVisit('Visit15', { delegate: 'F1', at: T.at1030 }),
    403,
    'delegate_not_authorized'
  );
  // 缺少代办人参数
  assertDomainError(
    () => app.familyVisit('Visit15', {}),
    403,
    'delegate_not_authorized'
  );
  const ok = app.familyVisit('Visit15', { delegate: 'F2', at: T.at1030 });
  assert.equal(ok.beneficiary, 'C41');
});

test('新代录请求可走完整评估并落账', async () => {
  const app = await loadApp();
  const result = app.fileChange({
    visit: 'Visit15',
    segment: 'V2',
    target: 'W4',
    delegate: 'F2',
    requested_at: '2026-12-18T11:28:30+08:00',
  });
  assert.match(result.change.id, /^H\d+$/);
  assert.equal(result.evaluation.confirmable, true);
  assert.ok(app.tables.family_changes.includes(result.change));
});
