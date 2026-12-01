// 办理应用：装载来源事实，持有本次运行的派生日志，
// 把业务规则组织成可被 HTTP 或测试直接调用的命令与视图。

import * as rules from './domain.mjs';
import { loadFromDir, loadFromHttp } from './load.mjs';

const { DomainError } = rules;

const resolveAt = (at) => at ?? new Date().toISOString();

function requireFields(input, fields) {
  for (const field of fields) {
    const value = input?.[field];
    if (value === undefined || value === null || value === '') {
      throw new DomainError(400, `缺少必填字段: ${field}`, ['missing_field', field]);
    }
  }
}

function nextId(rows, prefix) {
  let max = 0;
  for (const row of rows) {
    const match = new RegExp(`^${prefix}(\\d+)$`).exec(String(row.id ?? ''));
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}${max + 1}`;
}

export class App {
  constructor(sourceTables) {
    // 深拷贝来源表，命令只写本实例的表与派生日志，不触碰 samples 原始资料。
    this.tables = structuredClone(sourceTables);
    // 派生日志：园方确认作废、取消、改约取代、确认记录、名额改派记录。
    this.tables.pass_voids = [];
    this.tables.cancels = [];
    this.tables.rebooks = [];
    this.tables.confirmations = [];
    this.tables.award_returns = [];
  }

  static async fromDir(dirUrl) {
    return new App(await loadFromDir(dirUrl));
  }

  static async fromHttp(baseUrl) {
    return new App(await loadFromHttp(baseUrl));
  }

  #nextPassRef() {
    let max = 0;
    for (const segment of this.tables.visit_segments) {
      const match = /^PK(\d+)$/.exec(segment.pass_ref ?? '');
      if (match) max = Math.max(max, Number(match[1]));
    }
    return `PK${max + 1}`;
  }

  #findVisitSegments(visit) {
    const segments = this.tables.visit_segments.filter((s) => s.visit === visit);
    if (segments.length === 0) {
      throw new DomainError(404, `未登记的预约: ${visit}`, ['unknown_visit']);
    }
    return segments;
  }

  // —— 查询视图 ——

  voucherState(passRef, at) {
    return rules.voucherStatus(passRef, this.tables, resolveAt(at));
  }

  evaluateChange(changeId, at) {
    const change = this.tables.family_changes.find((c) => c.id === changeId);
    if (!change) {
      throw new DomainError(404, `未登记的换约请求: ${changeId}`, ['unknown_change']);
    }
    return rules.evaluateChange(change, this.tables, resolveAt(at));
  }

  // 家庭视图要求查询人（通常是社工代录时的实际提出人）当前持有该受益人的代理权限。
  familyVisit(visit, { delegate, at } = {}) {
    const time = resolveAt(at);
    const segments = this.#findVisitSegments(visit);
    const award = this.tables.awards.find((a) => a.id === segments[0].award);
    if (!rules.guardianAt(this.tables.guardians, award.beneficiary, delegate, time)) {
      throw new DomainError(
        403,
        '该代办人在查询时点没有此受益人的有效代理权限，不能查看对应材料',
        ['delegate_not_authorized']
      );
    }
    return rules.visitView(visit, this.tables, time);
  }

  parkSessions(at) {
    const time = resolveAt(at);
    return this.tables.capacity.map((capacity) => {
      const occ = rules.occupancy(capacity, this.tables, time);
      return {
        id: capacity.id,
        route: capacity.segment,
        starts_at: capacity.starts_at,
        public_seats: capacity.public_seats,
        seats_free: occ.seats_free,
        support: capacity.support,
        support_units: capacity.support_units,
        units_free: occ.units_free,
      };
    });
  }

  parkRoster(capacityId, at) {
    return rules.parkRosterView(capacityId, this.tables, resolveAt(at));
  }

  parkPass(passRef, at) {
    return rules.parkPassView(passRef, this.tables, resolveAt(at));
  }

  agency(agency, at) {
    return rules.agencyView(agency, this.tables, resolveAt(at));
  }

  settlement(folio, at) {
    if (!this.tables.sponsor_terms.some((t) => t.folio === folio)) {
      throw new DomainError(404, `未登记的资金方条款编号: ${folio}`, ['unknown_folio']);
    }
    return rules.settlementView(folio, this.tables, resolveAt(at));
  }

  // —— 办理命令 ——

  // 社工/家庭代录一条换约请求。记录本身不自动作废旧凭证；
  // 是否可确认由 evaluateChange 按代理权限、资源与旧凭证状态实时评估。
  fileChange(input) {
    requireFields(input, ['visit', 'segment', 'target', 'delegate', 'requested_at']);
    const segment = this.tables.visit_segments.find((s) => s.id === input.segment);
    if (!segment || segment.visit !== input.visit) {
      throw new DomainError(
        404,
        `预约 ${input.visit} 中没有导览段 ${input.segment}`,
        ['unknown_segment']
      );
    }
    if (!this.tables.capacity.some((c) => c.id === input.target)) {
      throw new DomainError(404, `未登记的场次: ${input.target}`, ['unknown_target']);
    }
    const change = {
      id: nextId(this.tables.family_changes, 'H'),
      visit: input.visit,
      segment: input.segment,
      target: input.target,
      delegate: input.delegate,
      requested_at: input.requested_at,
    };
    this.tables.family_changes.push(change);
    return {
      change,
      evaluation: rules.evaluateChange(change, this.tables, change.requested_at),
    };
  }

  // 园区确认换约：生成同预约、同段序的新段与新凭证，旧段标记被取代；
  // 旧凭证必须已有闸机回执或已确认作废（评估通过的前提）。
  confirmChange(changeId, { by = 'park', at } = {}) {
    const time = resolveAt(at);
    const change = this.tables.family_changes.find((c) => c.id === changeId);
    if (!change) {
      throw new DomainError(404, `未登记的换约请求: ${changeId}`, ['unknown_change']);
    }
    if (this.tables.confirmations.some((c) => c.change === changeId)) {
      throw new DomainError(409, '该换约请求已经确认', ['already_confirmed']);
    }
    const evaluation = rules.evaluateChange(change, this.tables, time);
    if (!evaluation.confirmable) {
      throw new DomainError(
        409,
        '换约请求当前不满足确认条件',
        evaluation.reasons
      );
    }

    const oldSegment = this.tables.visit_segments.find((s) => s.id === change.segment);
    const newSegment = {
      id: nextId(this.tables.visit_segments, 'V'),
      visit: change.visit,
      award: oldSegment.award,
      capacity: change.target,
      seq: oldSegment.seq,
      pass_ref: this.#nextPassRef(),
    };
    this.tables.visit_segments.push(newSegment);
    this.tables.rebooks.push({ segment: oldSegment.id, by_change: changeId, at: time });
    const confirmation = {
      change: changeId,
      by,
      at: time,
      new_segment: newSegment.id,
    };
    this.tables.confirmations.push(confirmation);

    const oldCapacityRoster = rules.parkRosterView(oldSegment.capacity, this.tables, time);
    return {
      confirmation,
      new_segment: newSegment,
      old_voucher: evaluation.old_voucher,
      released: {
        capacity: oldSegment.capacity,
        seats_free: oldCapacityRoster.seats_free,
        units_free: oldCapacityRoster.units_free,
      },
    };
  }

  // 家庭取消未完成段：需当前有效代理权限；
  // 旧凭证未作废前资源继续占用，等闸机回执或园方确认作废后才放出。
  cancelSegment(segmentId, { delegate, at } = {}) {
    requireFields({ delegate }, ['delegate']);
    const time = resolveAt(at);
    const segment = this.tables.visit_segments.find((s) => s.id === segmentId);
    if (!segment) {
      throw new DomainError(404, `未登记的导览段: ${segmentId}`, ['unknown_segment']);
    }
    const award = this.tables.awards.find((a) => a.id === segment.award);
    // 先核实办理人代理权限，再返回段的业务状态。
    if (!rules.guardianAt(this.tables.guardians, award.beneficiary, delegate, time)) {
      throw new DomainError(
        403,
        '取消操作的提出人当前没有该受益人的代理权限',
        ['delegate_not_authorized']
      );
    }
    const before = rules.segmentView(segment, this.tables, time);
    if (before.state === 'entered') {
      throw new DomainError(409, '该段已到场核销，不能取消', ['segment_already_entered']);
    }
    if (before.state === 'cancelled') {
      throw new DomainError(409, '该段已取消', ['already_cancelled']);
    }
    if (before.state === 'rebooked') {
      throw new DomainError(409, '该段已被换约取代', ['segment_rebooked']);
    }
    this.tables.cancels.push({ segment: segmentId, by: delegate, at: time });
    const after = rules.segmentView(segment, this.tables, time);
    return {
      segment: segmentId,
      state: after.state,
      release: after.release,
      possibly_used: after.voucher.possibly_used,
    };
  }

  // 园方确认旧凭证作废。若闸机曾识别（seen），返回可能已被使用的范围。
  voidPass(passRef, { by = 'park', at } = {}) {
    const time = resolveAt(at);
    if (!this.tables.visit_segments.some((s) => s.pass_ref === passRef)) {
      throw new DomainError(404, `未登记的凭证: ${passRef}`, ['unknown_pass']);
    }
    const before = rules.voucherStatus(passRef, this.tables, time);
    if (before.state === 'entered') {
      throw new DomainError(409, '凭证已有到场记录，按已消耗处理，不能作废', [
        'voucher_already_entered',
      ]);
    }
    if (before.state === 'erased') {
      throw new DomainError(409, '凭证已确认作废', ['already_void']);
    }
    this.tables.pass_voids.push({ pass_ref: passRef, by, at: time });
    const after = rules.voucherStatus(passRef, this.tables, time);
    return {
      pass_ref: passRef,
      state: after.state,
      voided_via: after.voided_via,
      possibly_used: before.possibly_used,
    };
  }

  // 更换随行照护者：不重新核验受益人认定资料，
  // 但必须核实办理确认的人（by_delegate）在当前时点仍有代理权限；
  // 新照护人继承原授权窗口的结束时间，登记为新的 guardian 授权。
  changeCompanion(visit, { by_delegate, new_delegate, at } = {}) {
    requireFields({ by_delegate, new_delegate }, ['by_delegate', 'new_delegate']);
    const time = resolveAt(at);
    const segments = this.#findVisitSegments(visit);
    const award = this.tables.awards.find((a) => a.id === segments[0].award);
    const authority = rules.guardianAt(
      this.tables.guardians,
      award.beneficiary,
      by_delegate,
      time
    );
    if (!authority) {
      throw new DomainError(
        403,
        '办理换照护人的代办人当前没有有效代理权限',
        ['delegate_not_authorized']
      );
    }
    const guardian = {
      id: nextId(this.tables.guardians, 'G'),
      beneficiary: award.beneficiary,
      delegate: new_delegate,
      from: time,
      to: authority.to,
    };
    this.tables.guardians.push(guardian);
    return {
      guardian,
      note: '换照护人无需重验受益人；已核实办理人当前代理权限',
    };
  }

  // 发放机构把当轮未核销份额改给同笔奖助下另一位符合条件的受益人。
  // 前提：受益人未到场、该访问旧凭证均已确认作废；且不得跨机构。
  reassignAward(awardId, { by_agency, to_beneficiary, companions, at } = {}) {
    requireFields({ by_agency, to_beneficiary }, ['by_agency', 'to_beneficiary']);
    const time = resolveAt(at);
    const award = this.tables.awards.find((a) => a.id === awardId);
    if (!award) {
      throw new DomainError(404, `未登记的奖助名额: ${awardId}`, ['unknown_award']);
    }
    if (award.agency !== by_agency) {
      throw new DomainError(
        403,
        '赞助名额只支持其指定机构与对象，未核销名额不能分给另一机构',
        ['cross_agency_forbidden']
      );
    }
    const view = rules.agencyAwardView(award, this.tables, time);
    if (!view.reassignable) {
      throw new DomainError(409, '该名额当前不能改派', view.reasons);
    }
    if (companions !== undefined && ![1, 2].includes(Number(companions))) {
      throw new DomainError(400, '亲子票照护随行者人数只能是 1 或 2', [
        'invalid_companions',
      ]);
    }

    const newAward = {
      id: nextId(this.tables.awards, 'A'),
      agency: award.agency,
      beneficiary: to_beneficiary,
      visit_limit: view.remaining,
      support: award.support,
      companions: companions === undefined ? award.companions : Number(companions),
    };
    this.tables.awards.push(newAward);

    // 同一资金方条款（folio 与按段份额）随当轮份额带到新受益人。
    const newTerms = this.tables.sponsor_terms
      .filter((t) => t.award === award.id)
      .map((t) => ({
        id: nextId(this.tables.sponsor_terms, 'S'),
        award: newAward.id,
        folio: t.folio,
        percent_first: t.percent_first,
        percent_next: t.percent_next,
      }));
    this.tables.sponsor_terms.push(...newTerms);

    this.tables.award_returns.push({
      award: award.id,
      by: by_agency,
      at: time,
      to_award: newAward.id,
    });

    return { new_award: newAward, sponsor_terms: newTerms };
  }

  // —— 外部事实补录（闸机 / 线路 / 志愿站）——

  addGateFact(input) {
    requireFields(input, ['pass_ref', 'device', 'event', 'observed_at', 'received_at']);
    if (!['entered', 'seen', 'erased'].includes(input.event)) {
      throw new DomainError(400, `未知闸机事件: ${input.event}`, ['invalid_event']);
    }
    if (!this.tables.visit_segments.some((s) => s.pass_ref === input.pass_ref)) {
      throw new DomainError(404, `凭证未登记: ${input.pass_ref}`, ['unknown_pass']);
    }
    const fact = {
      id: nextId(this.tables.gate_facts, 'E'),
      pass_ref: input.pass_ref,
      device: input.device,
      event: input.event,
      observed_at: input.observed_at,
      received_at: input.received_at,
    };
    this.tables.gate_facts.push(fact);
    return {
      fact,
      voucher: rules.voucherStatus(input.pass_ref, this.tables, fact.received_at),
    };
  }

  addRouteNotice(input) {
    requireFields(input, ['segment', 'event', 'noticed_at']);
    if (!this.tables.capacity.some((c) => c.segment === input.segment)) {
      throw new DomainError(404, `未登记的路线段: ${input.segment}`, ['unknown_segment_route']);
    }
    const notice = {
      id: nextId(this.tables.route_notices, 'R'),
      segment: input.segment,
      event: input.event,
      noticed_at: input.noticed_at,
    };
    this.tables.route_notices.push(notice);
    return { notice };
  }

  addSupportCheck(input) {
    requireFields(input, ['visit_segment', 'provider', 'state', 'fact_at']);
    if (!this.tables.visit_segments.some((s) => s.id === input.visit_segment)) {
      throw new DomainError(
        404,
        `未登记的导览段: ${input.visit_segment}`,
        ['unknown_segment']
      );
    }
    const check = {
      id: nextId(this.tables.support_checks, 'F'),
      visit_segment: input.visit_segment,
      provider: input.provider,
      state: input.state,
      fact_at: input.fact_at,
    };
    this.tables.support_checks.push(check);
    return { check };
  }
}
