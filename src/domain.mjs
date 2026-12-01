// 领域规则：在来源事实之上推导凭证生命周期、场次占用、换约评估、
// 家庭下一步、园区名单、机构名额与赞助结算。
// 全部为纯函数，不修改入参；观察时点 at 决定哪些事实已知
// （闸机按 received_at、通告按 noticed_at、支持事实按 fact_at、请求按 requested_at）。

export class DomainError extends Error {
  constructor(status, message, reasons = []) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.reasons = reasons;
  }
}

export function parseTime(value) {
  const t = Date.parse(value);
  if (Number.isNaN(t)) {
    throw new DomainError(400, `无法识别的时间: ${value}`, ['invalid_time']);
  }
  return t;
}

const list = (tables, name) => tables[name] ?? [];

// 代理授权窗口以带时区时间戳按实际时点比较，左闭右开 [from, to)。
export function guardianAt(guardians, beneficiary, delegate, at) {
  const t = parseTime(at);
  return (
    guardians.find(
      (g) =>
        g.beneficiary === beneficiary &&
        g.delegate === delegate &&
        parseTime(g.from) <= t &&
        t < parseTime(g.to)
    ) ?? null
  );
}

// 凭证生命周期：
//   issued  已发凭证，闸机尚无回执
//   seen    闸机识别但未登记放行（可能仍在离线名单、可能已被用过）
//   entered 已登记到场，份额与席位按实际消耗
//   erased  已明确作废（闸机 erased 或园方确认作废）
// 明确作废之后补传的入场不能复活凭证，只登记为冲突事实。
// 作废确认之前已收到的入场仍算到场消耗。
export function voucherStatus(passRef, tables, at) {
  const t = parseTime(at);
  const facts = list(tables, 'gate_facts')
    .filter((f) => f.pass_ref === passRef && parseTime(f.received_at) <= t)
    .sort(
      (a, b) =>
        parseTime(a.received_at) - parseTime(b.received_at) || a.id.localeCompare(b.id)
    );
  const adminVoids = list(tables, 'pass_voids').filter(
    (v) => v.pass_ref === passRef && parseTime(v.at) <= t
  );

  let firstVoid = null;
  let voidedVia = null;
  for (const f of facts.filter((f) => f.event === 'erased')) {
    const ts = parseTime(f.received_at);
    if (firstVoid === null || ts < firstVoid) {
      firstVoid = ts;
      voidedVia = 'gate';
    }
  }
  for (const v of adminVoids) {
    const ts = parseTime(v.at);
    if (firstVoid === null || ts < firstVoid) {
      firstVoid = ts;
      voidedVia = 'admin';
    }
  }

  const entered = facts.filter((f) => f.event === 'entered');
  const countedEntry = entered.filter(
    (f) => firstVoid === null || parseTime(f.received_at) <= firstVoid
  );
  const lateEntry = entered.filter(
    (f) => firstVoid !== null && parseTime(f.received_at) > firstVoid
  );
  const seen = facts.filter((f) => f.event === 'seen');
  const possiblyUsed = seen.map((f) => ({
    device: f.device,
    observed_at: f.observed_at,
    received_at: f.received_at,
  }));
  const conflicts = lateEntry.map((f) => ({
    fact: f.id,
    note: '入场回执晚于作废确认，已作废凭证不复活',
  }));

  if (countedEntry.length > 0) {
    return {
      pass_ref: passRef,
      state: 'entered',
      entered_at: countedEntry[0].observed_at,
      voided_via: null,
      possibly_used: possiblyUsed,
      conflicts,
    };
  }
  if (firstVoid !== null) {
    return {
      pass_ref: passRef,
      state: 'erased',
      voided_at: new Date(firstVoid).toISOString(),
      voided_via: voidedVia,
      possibly_used: possiblyUsed,
      conflicts,
    };
  }
  if (seen.length > 0) {
    return { pass_ref: passRef, state: 'seen', voided_via: null, possibly_used: possiblyUsed, conflicts };
  }
  return { pass_ref: passRef, state: 'issued', voided_via: null, possibly_used: [], conflicts };
}

// 单个导览段的派生状态。
// state: booked（有效预约）/ entered（已到场）/ cancelled（家庭取消，等待释放）
//        / void（凭证已作废但尚未改约）/ rebooked（已被确认的换约取代）
export function segmentView(segment, tables, at) {
  const capacity = list(tables, 'capacity').find((c) => c.id === segment.capacity);
  const award = list(tables, 'awards').find((a) => a.id === segment.award);
  const voucher = voucherStatus(segment.pass_ref, tables, at);

  const rebook = list(tables, 'rebooks').find(
    (r) => r.segment === segment.id && parseTime(r.at) <= parseTime(at)
  );
  const cancel = list(tables, 'cancels').find(
    (c) => c.segment === segment.id && parseTime(c.at) <= parseTime(at)
  );

  let state;
  if (rebook) state = 'rebooked';
  else if (voucher.state === 'entered') state = 'entered';
  else if (cancel) state = 'cancelled';
  else if (voucher.state === 'erased') state = 'void';
  else state = 'booked';

  // 线路通告只影响通告之后开场的同路线场次（如电梯检修导致无障碍路线不可用）。
  const routeNotices = list(tables, 'route_notices').filter(
    (n) =>
      n.segment === capacity.segment &&
      parseTime(n.noticed_at) <= parseTime(at) &&
      parseTime(capacity.starts_at) > parseTime(n.noticed_at)
  );

  const checks = list(tables, 'support_checks').filter(
    (c) => c.visit_segment === segment.id && parseTime(c.fact_at) <= parseTime(at)
  );
  const delivered = checks.filter((c) => c.state === 'delivered');
  const unfulfilled = checks.filter((c) => c.state !== 'delivered');

  // 线路变更或现场支持未兑现时，原段需要家庭选择替代场次或取消；
  // 凭证已作废而尚无新段时同样需要改约。
  const needsRebooking =
    state === 'void' ||
    (state === 'booked' && (routeNotices.length > 0 || unfulfilled.length > 0));

  // 席位与支持资源组占用：有效预约、已到场照计；
  // 已取消但旧凭证未收到闸机回执/未确认作废的，继续占用，不能提前重新放出。
  const held =
    state === 'booked' ||
    state === 'entered' ||
    (state === 'cancelled' && voucher.state !== 'erased');

  let release;
  if (state === 'cancelled') {
    release = voucher.state === 'erased' ? 'released' : 'pending_gate_receipt';
  } else if (held) {
    release = 'held';
  } else {
    release = 'released';
  }

  return {
    segment,
    award,
    capacity,
    voucher,
    state,
    routeNotices,
    delivered,
    unfulfilled,
    needsRebooking,
    held,
    release,
    partySize: 1 + award.companions, // 1 位受益人 + 机构确认的 1 或 2 位照护随行者
  };
}

// 场次占用：public_seats 按人计（含来访者与照护随行者），
// support_units 按每个需同类支持的家庭计 1 组。
export function occupancy(capacity, tables, at) {
  const parties = [];
  let seatsUsed = 0;
  let unitsUsed = 0;
  for (const segment of list(tables, 'visit_segments').filter(
    (s) => s.capacity === capacity.id
  )) {
    const view = segmentView(segment, tables, at);
    if (!view.held) continue;
    seatsUsed += view.partySize;
    unitsUsed += 1;
    parties.push({
      visit: segment.visit,
      seq: segment.seq,
      pass_ref: segment.pass_ref,
      party_size: view.partySize,
      support: view.award.support,
      state: view.state,
      release: view.release,
    });
  }
  return {
    capacity,
    parties,
    seats_used: seatsUsed,
    seats_free: capacity.public_seats - seatsUsed,
    units_used: unitsUsed,
    units_free: capacity.support_units - unitsUsed,
  };
}

// 评估一条 family_changes 请求在观察时点 at 是否可被园区确认。
// 代理权限按请求提出时点 requested_at 的授权窗口判断（社工代录的实际提出人）。
export function evaluateChange(change, tables, at) {
  const segment = list(tables, 'visit_segments').find((s) => s.id === change.segment);
  if (!segment || segment.visit !== change.visit) {
    return { confirmable: false, reasons: ['unknown_segment'], old_voucher: null };
  }
  const award = list(tables, 'awards').find((a) => a.id === segment.award);
  const reasons = [];

  if (
    !guardianAt(
      list(tables, 'guardians'),
      award.beneficiary,
      change.delegate,
      change.requested_at
    )
  ) {
    reasons.push('delegate_not_authorized');
  }

  const view = segmentView(segment, tables, at);
  if (view.state === 'entered') reasons.push('segment_already_entered');
  if (view.state === 'cancelled') reasons.push('segment_cancelled');
  if (view.state === 'rebooked') reasons.push('segment_rebooked');

  const target = list(tables, 'capacity').find((c) => c.id === change.target);
  if (!target) {
    reasons.push('unknown_target');
  } else {
    if (target.id === segment.capacity) reasons.push('same_session');
    if (target.support !== award.support) reasons.push('support_mismatch');
    if (parseTime(target.starts_at) <= parseTime(at)) reasons.push('session_passed');
    const occ = occupancy(target, tables, at);
    if (occ.units_free < 1) reasons.push('support_unavailable');
    if (occ.seats_free < view.partySize) reasons.push('seats_unavailable');
  }

  // 旧票必须已有闸机回执（到场消耗）或已确认作废，才能放出同行人数与时段。
  const voucher = voucherStatus(segment.pass_ref, tables, at);
  if (voucher.state === 'issued' || voucher.state === 'seen') {
    reasons.push('old_voucher_pending');
  }

  return {
    confirmable: reasons.length === 0,
    reasons,
    old_voucher: voucher,
  };
}

export function requestStatus(change, tables, at) {
  const t = parseTime(at);
  const confirmations = list(tables, 'confirmations').filter(
    (c) => parseTime(c.at) <= t
  );
  if (confirmations.some((c) => c.change === change.id)) return 'confirmed';
  for (const conf of confirmations) {
    const other = list(tables, 'family_changes').find((c) => c.id === conf.change);
    if (other && other.segment === change.segment && other.id !== change.id) {
      return 'superseded';
    }
  }
  return 'pending';
}

// 适用替代场次：支持类型匹配、尚未开场、未受线路通告影响、
// 且支持资源组与普通席位都容得下该家庭（受益人 + 机构确认的照护人数）。
export function findAlternatives(view, tables, at) {
  const t = parseTime(at);
  return list(tables, 'capacity')
    .filter((c) => c.id !== view.capacity.id)
    .filter((c) => c.support === view.award.support)
    .filter((c) => parseTime(c.starts_at) > t)
    .filter(
      (c) =>
        !list(tables, 'route_notices').some(
          (n) =>
            n.segment === c.segment &&
            parseTime(n.noticed_at) <= t &&
            parseTime(c.starts_at) > parseTime(n.noticed_at)
        )
    )
    .map((c) => ({ capacity: c, occ: occupancy(c, tables, at) }))
    .filter(
      ({ occ }) =>
        occ.units_free >= 1 && occ.seats_free >= 1 + view.award.companions
    )
    .map(({ capacity: c, occ }) => ({
      id: c.id,
      route: c.segment,
      starts_at: c.starts_at,
      public_seats: c.public_seats,
      seats_free: occ.seats_free,
      support_units: c.support_units,
      units_free: occ.units_free,
    }))
    .sort((a, b) => parseTime(a.starts_at) - parseTime(b.starts_at));
}

// 家庭视角：从预约直接读出下一步。
// next_step: choose_session（选场次）/ change_companion（换陪同）
//             await_park（等园区处理）/ done（手续已办完）
export function visitView(visit, tables, at) {
  const t = parseTime(at);
  const segments = list(tables, 'visit_segments').filter((s) => s.visit === visit);
  if (segments.length === 0) {
    throw new DomainError(404, `未登记的预约: ${visit}`, ['unknown_visit']);
  }
  const award = list(tables, 'awards').find((a) => a.id === segments[0].award);

  const views = segments.map((segment) => {
    const view = segmentView(segment, tables, at);
    const requests = list(tables, 'family_changes')
      .filter((c) => c.segment === segment.id && parseTime(c.requested_at) <= t)
      .map((c) => {
        const evaluation = evaluateChange(c, tables, at);
        let status = requestStatus(c, tables, at);
        // 提出人在请求时点已无代理权限的记录不予受理，不作为待办。
        if (status === 'pending' && evaluation.reasons.includes('delegate_not_authorized')) {
          status = 'rejected';
        }
        return {
          id: c.id,
          target: c.target,
          delegate: c.delegate,
          requested_at: c.requested_at,
          status,
          evaluation,
        };
      });
    const alternatives = view.needsRebooking ? findAlternatives(view, tables, at) : [];
    return { ...view, requests, alternatives };
  });

  const effective = views.filter((v) => v.state !== 'rebooked');
  const started = views.some((v) => v.voucher.state === 'entered');
  const unfinished = effective.filter((v) => v.state === 'booked' || v.state === 'void');
  const needy = unfinished.filter((v) => v.needsRebooking);
  const pending = views.flatMap((v) => v.requests).filter((r) => r.status === 'pending');
  const confirmablePending = pending.some((r) => r.evaluation.confirmable);

  let nextStep;
  if (effective.every((v) => v.state === 'entered' || v.state === 'cancelled')) {
    nextStep = 'done'; // 各段均已到场或已取消未完成部分
  } else if (confirmablePending) {
    nextStep = 'await_park'; // 请求有效且资源齐备，等园区确认
  } else if (needy.length > 0 || pending.length > 0) {
    nextStep = 'choose_session'; // 原段不可用或在途请求无法落实，需另选
  } else if (started && unfinished.length > 0) {
    // 已开访：受益人不可更换，剩余段手续齐备时，家庭仍可办理的变更只有换照护人。
    nextStep = 'change_companion';
  } else {
    nextStep = 'done'; // 未开访且各段均有有效预约，手续办完，按时到场即可
  }

  const availableActions = [];
  if (needy.length > 0) availableActions.push('choose_session');
  if (unfinished.some((v) => v.state === 'booked')) availableActions.push('file_change');
  if (unfinished.length > 0) availableActions.push('cancel_segment');
  availableActions.push('change_companion');

  return {
    visit,
    at: new Date(t).toISOString(),
    beneficiary: award.beneficiary,
    award: {
      id: award.id,
      agency: award.agency,
      support: award.support,
      companions: award.companions,
      visit_limit: award.visit_limit,
    },
    started,
    next_step: nextStep,
    available_actions: availableActions,
    segments: views.map((v) => ({
      id: v.segment.id,
      seq: v.segment.seq,
      route: v.capacity.segment,
      starts_at: v.capacity.starts_at,
      state: v.state,
      release: v.release,
      party_size: v.partySize,
      support: v.award.support,
      voucher: {
        pass_ref: v.segment.pass_ref,
        state: v.voucher.state,
        voided_via: v.voucher.voided_via,
        possibly_used: v.voucher.possibly_used,
        conflicts: v.voucher.conflicts,
      },
      route_notices: v.routeNotices,
      support_delivered: v.delivered,
      support_unfulfilled: v.unfulfilled,
      requests: v.requests,
      alternatives: v.alternatives,
    })),
  };
}

// 机构名额视图：判断当轮份额是否还能改给另一位符合该笔奖助的受益人。
export function agencyAwardView(award, tables, at) {
  const segments = list(tables, 'visit_segments').filter((s) => s.award === award.id);
  const visits = [...new Set(segments.map((s) => s.visit))];
  const views = segments.map((s) => segmentView(s, tables, at));
  const enteredVisits = visits.filter((v) =>
    views.some((w) => w.segment.visit === v && w.voucher.state === 'entered')
  );
  const heldVisits = visits.filter((v) =>
    views.some(
      (w) =>
        w.segment.visit === v && w.held && w.voucher.state !== 'entered'
    )
  );
  const returned = list(tables, 'award_returns').some(
    (r) => r.award === award.id && parseTime(r.at) <= parseTime(at)
  );
  const allAccounted = views.every(
    (w) => w.voucher.state === 'entered' || w.voucher.state === 'erased'
  );
  const arrived = enteredVisits.length > 0;
  const remaining = returned
    ? 0
    : award.visit_limit - enteredVisits.length - heldVisits.length;

  const reasons = [];
  if (returned) reasons.push('already_reassigned');
  if (arrived) reasons.push('visit_started'); // 已开访，只能换随行照护者
  if (!allAccounted) reasons.push('vouchers_outstanding'); // 旧凭证未全部确认作废
  if (!returned && !arrived && allAccounted && remaining <= 0) {
    reasons.push('quota_exhausted');
  }

  const folios = [
    ...new Set(
      list(tables, 'sponsor_terms')
        .filter((t) => t.award === award.id)
        .map((t) => t.folio)
    ),
  ];

  return {
    id: award.id,
    agency: award.agency,
    beneficiary: award.beneficiary,
    support: award.support,
    companions: award.companions,
    visit_limit: award.visit_limit,
    visits_entered: enteredVisits.length,
    visits_held: heldVisits.length,
    remaining,
    reassignable: reasons.length === 0,
    reasons,
    folios,
  };
}

export function agencyView(agency, tables, at) {
  const awards = list(tables, 'awards').filter((a) => a.agency === agency);
  return {
    agency,
    awards: awards.map((a) => agencyAwardView(a, tables, at)),
  };
}

// 赞助结算：只读取履约事实（各段是否到场、按条款消耗的份额）与实际所用支持，
// 不包含受益人、代办人等身份明细。
export function settlementView(folio, tables, at) {
  const terms = list(tables, 'sponsor_terms').filter((t) => t.folio === folio);
  const visits = [];
  for (const term of terms) {
    const award = list(tables, 'awards').find((a) => a.id === term.award);
    if (!award) continue;
    const segments = list(tables, 'visit_segments').filter((s) => s.award === award.id);
    const byVisit = new Map();
    for (const s of segments) {
      if (!byVisit.has(s.visit)) byVisit.set(s.visit, []);
      byVisit.get(s.visit).push(s);
    }
    for (const [visit, rows] of byVisit) {
      const segmentRows = rows
        .sort((a, b) => a.seq - b.seq)
        .map((s) => {
          const view = segmentView(s, tables, at);
          const entered = view.voucher.state === 'entered';
          const share = s.seq === 1 ? term.percent_first : term.percent_next;
          return {
            seq: s.seq,
            state: view.state,
            consumed_percent: entered ? share : 0,
            support_need: award.support,
            support_delivered: view.delivered.map((c) => ({
              provider: c.provider,
              fact_at: c.fact_at,
            })),
            support_unfulfilled: view.unfulfilled.map((c) => ({
              provider: c.provider,
              state: c.state,
              fact_at: c.fact_at,
            })),
          };
        });
      const consumedPercent = Math.min(
        100,
        segmentRows.reduce((sum, s) => sum + s.consumed_percent, 0)
      );
      visits.push({
        visit,
        award: award.id,
        redeemed_after_first: segmentRows.some(
          (s) => s.seq === 1 && s.state === 'entered'
        ),
        consumed_percent: consumedPercent,
        segments: segmentRows,
      });
    }
  }
  return { folio, visits };
}

// 园区场次名单：最少资料——每组人只有凭证、段序、人数与支持需求，
// 不含受益人身份与身体情况说明。
export function parkRosterView(capacityId, tables, at) {
  const capacity = list(tables, 'capacity').find((c) => c.id === capacityId);
  if (!capacity) {
    throw new DomainError(404, `未登记的场次: ${capacityId}`, ['unknown_capacity']);
  }
  const occ = occupancy(capacity, tables, at);
  return {
    capacity: capacity.id,
    route: capacity.segment,
    starts_at: capacity.starts_at,
    public_seats: capacity.public_seats,
    seats_free: occ.seats_free,
    support: capacity.support,
    support_units: capacity.support_units,
    units_free: occ.units_free,
    parties: occ.parties,
  };
}

// 入场前给园方的凭证：只列入场或随行所需信息。
export function parkPassView(passRef, tables, at) {
  const segment = list(tables, 'visit_segments').find((s) => s.pass_ref === passRef);
  if (!segment) {
    throw new DomainError(404, `未登记的凭证: ${passRef}`, ['unknown_pass']);
  }
  const view = segmentView(segment, tables, at);
  return {
    pass_ref: passRef,
    visit: segment.visit,
    seq: segment.seq,
    route: view.capacity.segment,
    starts_at: view.capacity.starts_at,
    party_size: view.partySize,
    support: view.award.support,
    state: view.state,
    voucher_state: view.voucher.state,
  };
}
