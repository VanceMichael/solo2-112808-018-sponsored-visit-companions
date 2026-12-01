import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import { App } from '../src/app.mjs';
import { makeAppServer } from '../src/server.mjs';

const samplesDir = new URL('../samples/', import.meta.url);
const AT = '2026-12-18T11:29:00+08:00';

async function startServer() {
  const app = await App.fromDir(samplesDir);
  const server = makeAppServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { app, server, base };
}

function stop(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function api(base, method, path, { role, body, headers = {}, query } = {}) {
  const url = `${base}${path}${query ? `?${query}` : ''}`;
  const reply = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { 'x-role': role } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  const text = await reply.text();
  if (text) json = JSON.parse(text);
  return { status: reply.status, json };
}

test('健康检查与未知接口', async () => {
  const { server, base } = await startServer();
  try {
    const health = await api(base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const missing = await api(base, 'GET', '/no-such-endpoint');
    assert.equal(missing.status, 404);

    const methodMismatch = await api(base, 'GET', '/gate/facts', { role: 'gate' });
    assert.equal(methodMismatch.status, 405);
  } finally {
    await stop(server);
  }
});

test('HTTP 全流程：家庭查下一步 → 社工代录 → 园区确认 → 名单与视图更新', async () => {
  const { server, base } = await startServer();
  try {
    // 10:30 时家庭看到的下一步是选场次
    const before = await api(base, 'GET', '/visits/Visit15', {
      role: 'family',
      query: 'delegate=F2&at=2026-12-18T10:30:00%2B08:00',
    });
    assert.equal(before.status, 200);
    assert.equal(before.json.next_step, 'choose_session');

    // 角色隔离：family 不能查园区名单
    const forbidden = await api(base, 'GET', '/park/sessions/W3/roster', { role: 'family' });
    assert.equal(forbidden.status, 403);

    // 无代理参数 → 403
    const noDelegate = await api(base, 'GET', '/visits/Visit15', { role: 'family' });
    assert.equal(noDelegate.status, 403);
    assert.ok(noDelegate.json.reasons.includes('delegate_not_authorized'));

    // 社工代录新请求 H4：V2 → W4（此时 PK2 已作废、W4 有空位）
    const filed = await api(base, 'POST', '/visits/Visit15/changes', {
      role: 'social-worker',
      body: {
        segment: 'V2',
        target: 'W4',
        delegate: 'F2',
        requested_at: '2026-12-18T11:28:30+08:00',
      },
    });
    assert.equal(filed.status, 201, JSON.stringify(filed.json));
    assert.equal(filed.json.evaluation.confirmable, true);
    const changeId = filed.json.change.id;
    assert.match(changeId, /^H\d+$/);

    // 只有 park 角色能确认
    const wrongRole = await api(base, 'POST', `/changes/${changeId}/confirm`, {
      role: 'social-worker',
      body: { at: AT },
    });
    assert.equal(wrongRole.status, 403);

    const confirmed = await api(base, 'POST', `/changes/${changeId}/confirm`, {
      role: 'park',
      body: { at: AT },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.new_segment.capacity, 'W4');

    // 家庭视图下一步变为换陪同（访问已开访、剩余段已落实）
    const after = await api(base, 'GET', '/visits/Visit15', {
      role: 'family',
      query: `delegate=F2&at=${encodeURIComponent(AT)}`,
    });
    assert.equal(after.status, 200);
    assert.equal(after.json.next_step, 'change_companion');

    // 园区 W4 名单出现该家庭，资料最少化
    const roster = await api(base, 'GET', '/park/sessions/W4/roster', {
      role: 'park',
      query: `at=${encodeURIComponent(AT)}`,
    });
    assert.equal(roster.status, 200);
    const party = roster.json.parties.find((p) => p.visit === 'Visit15');
    assert.ok(party);
    assert.equal(party.party_size, 2);
    assert.equal(party.support, 'ramp');
    assert.ok(!('beneficiary' in party));

    // 园区凭证不含身份明细
    const pass = await api(base, 'GET', `/park/passes/${confirmed.json.new_segment.pass_ref}`, {
      role: 'park',
      query: `at=${encodeURIComponent(AT)}`,
    });
    assert.equal(pass.status, 200);
    assert.equal(pass.json.route, 'Garden');
    assert.ok(!JSON.stringify(pass.json).includes('C41'));
  } finally {
    await stop(server);
  }
});

test('HTTP 闸机补传与作废：晚到入场不复活作废凭证', async () => {
  const { server, base } = await startServer();
  try {
    // 园方确认 PK6 作废
    const voided = await api(base, 'POST', '/passes/PK6/void', {
      role: 'park',
      body: { at: '2026-12-18T12:00:00+08:00' },
    });
    assert.equal(voided.status, 200);
    assert.equal(voided.json.state, 'erased');

    // gate 角色补传一条入场（收到时间晚于作废）
    const late = await api(base, 'POST', '/gate/facts', {
      role: 'gate',
      body: {
        pass_ref: 'PK6',
        device: 'N03',
        event: 'entered',
        observed_at: '2026-12-18T12:10:00+08:00',
        received_at: '2026-12-18T12:31:00+08:00',
      },
    });
    assert.equal(late.status, 201);
    assert.equal(late.json.voucher.state, 'erased');
    assert.equal(late.json.voucher.conflicts.length, 1);

    // 闸机角色之外不能上报事实
    const denied = await api(base, 'POST', '/gate/facts', {
      role: 'park',
      body: { pass_ref: 'PK6', device: 'X', event: 'seen', observed_at: '', received_at: '' },
    });
    assert.equal(denied.status, 403);

    const pass = await api(base, 'GET', '/park/passes/PK6', {
      role: 'park',
      query: 'at=2026-12-18T12:32:00%2B08:00',
    });
    assert.equal(pass.json.voucher_state, 'erased');
  } finally {
    await stop(server);
  }
});

test('HTTP 机构名额与赞助结算的角色与字段隔离', async () => {
  const { server, base } = await startServer();
  try {
    // 机构只能查自己
    const own = await api(base, 'GET', '/agency/Dahlia/awards', {
      role: 'agency',
      headers: { 'x-agency': 'Dahlia' },
    });
    assert.equal(own.status, 200);
    const a9 = own.json.awards.find((a) => a.id === 'A9');
    assert.equal(a9.reassignable, false);
    assert.ok(a9.reasons.includes('vouchers_outstanding'));

    const cross = await api(base, 'GET', '/agency/Dahlia/awards', {
      role: 'agency',
      headers: { 'x-agency': 'Cedar' },
    });
    assert.equal(cross.status, 403);

    // 赞助结算可读履约事实，但不含身份明细（演练事实发生在 12-18，需显式 at）
    const settlement = await api(base, 'GET', '/settlement/NPO-A', {
      role: 'sponsor',
      query: 'at=2026-12-18T11:27:00%2B08:00',
    });
    assert.equal(settlement.status, 200);
    assert.equal(settlement.json.visits[0].consumed_percent, 60);
    assert.ok(!JSON.stringify(settlement.json).includes('C41'));

    // sponsor 不能访问机构名额
    const denied = await api(base, 'GET', '/agency/Cedar/awards', {
      role: 'sponsor',
      headers: { 'x-agency': 'Cedar' },
    });
    assert.equal(denied.status, 403);

    // 机构改派全流程（先作废 PK6）
    await api(base, 'POST', '/passes/PK6/void', {
      role: 'park',
      body: { at: '2026-12-18T12:00:00+08:00' },
    });
    const reassign = await api(base, 'POST', '/awards/A9/reassign', {
      role: 'agency',
      headers: { 'x-agency': 'Dahlia' },
      body: { by_agency: 'Dahlia', to_beneficiary: 'C77', at: '2026-12-18T12:05:00+08:00' },
    });
    assert.equal(reassign.status, 201, JSON.stringify(reassign.json));
    assert.equal(reassign.json.new_award.beneficiary, 'C77');
    assert.equal(reassign.json.sponsor_terms[0].folio, 'NPO-B');
  } finally {
    await stop(server);
  }
});

test('HTTP 换照护人需要有效代理权限', async () => {
  const { server, base } = await startServer();
  try {
    const denied = await api(base, 'POST', '/visits/Visit15/companion', {
      role: 'social-worker',
      body: { by_delegate: 'F1', new_delegate: 'F8', at: '2026-12-18T10:30:00+08:00' },
    });
    assert.equal(denied.status, 403);
    assert.ok(denied.json.reasons.includes('delegate_not_authorized'));

    const ok = await api(base, 'POST', '/visits/Visit15/companion', {
      role: 'family',
      body: { by_delegate: 'F2', new_delegate: 'F8', at: '2026-12-18T12:00:00+08:00' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.guardian.delegate, 'F8');
  } finally {
    await stop(server);
  }
});

test('非法 JSON 返回 400', async () => {
  const { server, base } = await startServer();
  try {
    const reply = await fetch(`${base}/gate/facts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-role': 'gate' },
      body: '{not json',
    });
    assert.equal(reply.status, 400);
  } finally {
    await stop(server);
  }
});
