// 办理服务 HTTP 接口。角色经 x-role 请求头区分：
// family / social-worker / park / agency / sponsor / gate / volunteer。
// 业务规则全部在 src/domain.mjs 与 src/app.mjs，这里只做路由、鉴权与序列化。

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

import { App } from './app.mjs';
import { DomainError } from './domain.mjs';

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError(400, '请求体不是有效的 JSON', ['invalid_json']);
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function makeAppServer(app) {
  const routes = [
    {
      method: 'GET',
      pattern: /^\/health$/,
      roles: null,
      status: 200,
      handler: () => ({ ok: true, service: 'sponsored-visit-companions' }),
    },
    {
      method: 'GET',
      pattern: /^\/visits\/([^/]+)$/,
      roles: ['family', 'social-worker'],
      status: 200,
      handler: ({ params, query }) =>
        app.familyVisit(params[0], {
          delegate: query.get('delegate') ?? undefined,
          at: query.get('at') ?? undefined,
        }),
    },
    {
      method: 'GET',
      pattern: /^\/park\/sessions$/,
      roles: ['park', 'social-worker', 'agency'],
      status: 200,
      handler: ({ query }) => ({ sessions: app.parkSessions(query.get('at') ?? undefined) }),
    },
    {
      method: 'GET',
      pattern: /^\/park\/sessions\/([^/]+)\/roster$/,
      roles: ['park'],
      status: 200,
      handler: ({ params, query }) => app.parkRoster(params[0], query.get('at') ?? undefined),
    },
    {
      method: 'GET',
      pattern: /^\/park\/passes\/([^/]+)$/,
      roles: ['park'],
      status: 200,
      handler: ({ params, query }) => app.parkPass(params[0], query.get('at') ?? undefined),
    },
    {
      method: 'GET',
      pattern: /^\/agency\/([^/]+)\/awards$/,
      roles: ['agency'],
      status: 200,
      handler: ({ params, req, query }) => {
        if (req.headers['x-agency'] !== params[0]) {
          throw new DomainError(403, '只能查询本机构的名额', ['agency_scope_mismatch']);
        }
        return app.agency(params[0], query.get('at') ?? undefined);
      },
    },
    {
      method: 'GET',
      pattern: /^\/settlement\/([^/]+)$/,
      roles: ['sponsor', 'agency'],
      status: 200,
      handler: ({ params, query }) => app.settlement(params[0], query.get('at') ?? undefined),
    },
    {
      method: 'POST',
      pattern: /^\/visits\/([^/]+)\/changes$/,
      roles: ['social-worker'],
      status: 201,
      handler: ({ params, body }) => app.fileChange({ visit: params[0], ...body }),
    },
    {
      method: 'POST',
      pattern: /^\/changes\/([^/]+)\/confirm$/,
      roles: ['park'],
      status: 200,
      handler: ({ params, body }) => app.confirmChange(params[0], body ?? {}),
    },
    {
      method: 'POST',
      pattern: /^\/segments\/([^/]+)\/cancel$/,
      roles: ['family', 'social-worker'],
      status: 200,
      handler: ({ params, body }) => app.cancelSegment(params[0], body ?? {}),
    },
    {
      method: 'POST',
      pattern: /^\/passes\/([^/]+)\/void$/,
      roles: ['park'],
      status: 200,
      handler: ({ params, body }) => app.voidPass(params[0], body ?? {}),
    },
    {
      method: 'POST',
      pattern: /^\/visits\/([^/]+)\/companion$/,
      roles: ['family', 'social-worker'],
      status: 200,
      handler: ({ params, body }) => app.changeCompanion(params[0], body ?? {}),
    },
    {
      method: 'POST',
      pattern: /^\/awards\/([^/]+)\/reassign$/,
      roles: ['agency'],
      status: 201,
      handler: ({ params, body, req }) => {
        if (req.headers['x-agency'] !== body?.by_agency) {
          throw new DomainError(403, '请求机构与代理头不一致', ['agency_scope_mismatch']);
        }
        return app.reassignAward(params[0], body ?? {});
      },
    },
    {
      method: 'POST',
      pattern: /^\/gate\/facts$/,
      roles: ['gate'],
      status: 201,
      handler: ({ body }) => app.addGateFact(body ?? {}),
    },
    {
      method: 'POST',
      pattern: /^\/route-notices$/,
      roles: ['park'],
      status: 201,
      handler: ({ body }) => app.addRouteNotice(body ?? {}),
    },
    {
      method: 'POST',
      pattern: /^\/support-checks$/,
      roles: ['volunteer'],
      status: 201,
      handler: ({ body }) => app.addSupportCheck(body ?? {}),
    },
  ];

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      const role = req.headers['x-role'] ?? '';
      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      const pathname = url.pathname;

      let pathMatch = null;
      let methodMatch = null;
      for (const route of routes) {
        const match = route.pattern.exec(pathname);
        if (!match) continue;
        if (route.method === req.method) {
          pathMatch = route;
          break;
        }
        methodMatch = route;
      }

      if (!pathMatch) {
        if (methodMatch) {
          sendJson(res, 405, { error: `该接口只接受 ${methodMatch.method}`, allow: methodMatch.method });
          return;
        }
        sendJson(res, 404, { error: '未登记的接口', endpoints: routes.map((r) => `${r.method} ${r.pattern}`) });
        return;
      }

      if (pathMatch.roles && !pathMatch.roles.includes(role)) {
        throw new DomainError(
          403,
          `角色 ${role || '(未提供 x-role)'} 无权访问该接口`,
          ['forbidden_role']
        );
      }

      const result = await pathMatch.handler({
        params: pathMatch.pattern.exec(pathname).slice(1),
        query: url.searchParams,
        body,
        req,
        res,
      });
      sendJson(res, pathMatch.status, result);
    } catch (error) {
      if (error instanceof DomainError) {
        sendJson(res, error.status, { error: error.message, reasons: error.reasons });
        return;
      }
      console.error('[server] 未处理错误:', error);
      sendJson(res, 500, { error: '服务内部错误' });
    }
  });
}

async function main() {
  const port = Number(process.env.PORT ?? 8080);
  let app;
  if (process.env.SOURCE_BASE) {
    app = await App.fromHttp(process.env.SOURCE_BASE);
    console.log(`已从资料服务装载来源: ${process.env.SOURCE_BASE}`);
  } else if (process.env.SAMPLES_DIR) {
    const dir = pathToFileURL(`${resolve(process.env.SAMPLES_DIR)}/`);
    app = await App.fromDir(dir);
    console.log(`已从目录装载来源: ${process.env.SAMPLES_DIR}`);
  } else {
    app = await App.fromDir(new URL('../samples/', import.meta.url));
    console.log('已从内置 samples 装载来源');
  }
  const server = makeAppServer(app);
  server.listen(port, '127.0.0.1', () => {
    console.log(`公益参观办理服务已启动 http://127.0.0.1:${server.address().port}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
