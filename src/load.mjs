// 来源资料加载：既可直接读 samples 目录，也可从 sources/serve.mjs 的 /feeds 读取。
// 资料是各方分别报告的原始事实，办理服务只读不改；派生记录保存在 App 内。

import { readFile } from 'node:fs/promises';

export const TABLE_NAMES = [
  'awards',
  'guardians',
  'capacity',
  'visit_segments',
  'gate_facts',
  'route_notices',
  'sponsor_terms',
  'support_checks',
  'family_changes',
];

export async function loadFromDir(dirUrl) {
  const tables = {};
  for (const name of TABLE_NAMES) {
    tables[name] = JSON.parse(
      await readFile(new URL(`${name}.json`, dirUrl), 'utf8')
    );
  }
  return tables;
}

export async function loadFromHttp(baseUrl) {
  const base = baseUrl.replace(/\/$/, '');
  const feeds = await fetch(`${base}/feeds`);
  if (!feeds.ok) {
    throw new Error(`资料清单读取失败: ${feeds.status}`);
  }
  const names = await feeds.json();
  const tables = {};
  await Promise.all(
    names.map(async (name) => {
      const reply = await fetch(`${base}/feeds/${name}`);
      if (!reply.ok) throw new Error(`资料 ${name} 读取失败: ${reply.status}`);
      tables[name] = await reply.json();
    })
  );
  return tables;
}
