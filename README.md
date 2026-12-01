# 公益参观席位的随行支持与改约

## 本地资料服务

资料使用模拟编号、组织和时点，供合作方在本机联调。它们记录各方分别报告的事实。准备 Node.js 22.23.4 与 npm 后，可直接运行：

```sh
npm ci --offline
npm test
npm run sources
```

默认在本机 8040 端口读取演练资料，环境变量 `PORT` 可更改监听端口。
`GET /feeds` 返回资料名称清单，`GET /feeds/资料名` 返回对应原始记录的 JSON 数组。所有资料也可直接从 `samples` 读取。
测试检查资料与读取接口、来源记录之间的关联和原始记录内容。

## 资料约定

awards 的 visit_limit 以受益人访问次数计，support 为场地可据以准备的需求简称。capacity 的 public_seats 包含来访者和照护随行者，support_units 分别按轮椅路线的资源组计。visit_segments 每个申请可含多个不同序号的连续段，pass_ref 引用该段凭证。gate_facts 的 entered 为到场，seen 为闸机识别但未登记放行，erased 为已明确作废。sponsor_terms 给出票面奖助的按段份额和有效范围，folio 对应资金方条款编号。support_checks 是独立志愿站关于实际服务发生的事实，与闸机放行分开。
原始资料的空值以 JSON null 表示，编号按各表的来源解释。除另有说明外，带时区的时间戳按实际时点比较。

- `awards` 包含 `id`、`agency`、`beneficiary`、`visit_limit`、`support`、`companions`。
- `guardians` 包含 `id`、`beneficiary`、`delegate`、`from`、`to`。
- `capacity` 包含 `id`、`segment`、`public_seats`、`support`、`support_units`、`starts_at`。
- `visit_segments` 包含 `id`、`visit`、`award`、`capacity`、`seq`、`pass_ref`。
- `gate_facts` 包含 `id`、`pass_ref`、`device`、`event`、`observed_at`、`received_at`。
- `route_notices` 包含 `id`、`segment`、`event`、`noticed_at`。
- `sponsor_terms` 包含 `id`、`award`、`folio`、`percent_first`、`percent_next`。
- `support_checks` 包含 `id`、`visit_segment`、`provider`、`state`、`fact_at`。

`family_changes` 社工代录的后续预约请求，delegate 表示实际提出人，原凭证仍引用 visit_segments，不因家庭接受建议自动作废。

guardians 的授权窗口以本地时间左闭右开。support_units 按每个需同类支持的家庭计，public_seats 按人计。
- `family_changes` 包含 `id`、`visit`、`segment`、`target`、`delegate`、`requested_at`。

## 参观办理服务

在来源资料之上实现换约、作废、改派、换照护人与四类视角的 Node.js 服务。来源表仍由 `samples` 或资料服务原样提供，办理过程中产生的新段、新凭证、作废确认、取消、授权与改派记录只保存在服务进程内，不回写原始资料。

```sh
npm test            # 来源契约 + 领域规则 + HTTP 端到端，共 21 个用例
npm run sources     # 先启动资料服务（默认 8040）
npm start           # 办理服务，默认读 samples，监听 127.0.0.1:8080
PORT=9000 npm start
SOURCE_BASE=http://127.0.0.1:8040 npm start   # 改为从资料服务装载
SAMPLES_DIR=/path/to/samples npm start        # 也可指定资料目录
```

所有时间参数（查询串 `at` 或请求体 `at`）按带时区时间戳的实际时点比较；不传 `at` 时取服务当前时间。演练数据发生在 2026-12-18，联调时请显式传 `at`（测试与下文示例均如此）。

### 角色与接口

请求头 `x-role` 区分角色：`family`、`social-worker`、`park`、`agency`、`sponsor`、`gate`、`volunteer`。机构接口另需 `x-agency` 与路径机构一致。

| 方法与路径 | 角色 | 说明 |
| --- | --- | --- |
| `GET /health` | 任意 | 健康检查 |
| `GET /visits/:visit?delegate=F2&at=...` | family / social-worker | 家庭视图：各段状态、凭证、请求评估、替代场次与 `next_step`；`delegate` 在 `at` 时点须有该受益人的有效代理权限，否则 403 |
| `GET /park/sessions?at=...` | park / social-worker / agency | 各场次普通席位与支持资源组余量 |
| `GET /park/sessions/:id/roster?at=...` | park | 场次实际可接纳的一组人：凭证、段序、人数、支持需求、占用/释放状态 |
| `GET /park/passes/:pass_ref?at=...` | park | 入场凭证，只含入场与随行所需信息 |
| `GET /agency/:agency/awards?at=...` | agency（`x-agency` 一致） | 机构名额用量与 `reassignable` 判定及原因 |
| `GET /settlement/:folio?at=...` | sponsor / agency | 按资金方条款的履约消耗与所用支持，无身份明细 |
| `POST /visits/:visit/changes` | social-worker | 代录换约请求 `{segment,target,delegate,requested_at}`，返回实时评估 |
| `POST /changes/:id/confirm` | park | 确认换约：生成同序新段与新凭证、旧段标记被取代、释放旧场次 |
| `POST /segments/:id/cancel` | family / social-worker | 取消未完成段 `{delegate,at?}`；先校验代理权限 |
| `POST /passes/:pass_ref/void` | park | 园方确认旧凭证作废，返回 `seen` 事实所示可能已用范围 |
| `POST /visits/:visit/companion` | family / social-worker | 换随行照护人 `{by_delegate,new_delegate,at?}`，登记新授权窗口 |
| `POST /awards/:id/reassign` | agency（`x-agency`=body.`by_agency`） | 当轮份额改给同机构另一受益人 `{to_beneficiary,companions?}` |
| `POST /gate/facts` | gate | 补录 `entered` / `seen` / `erased` 闸机事实 |
| `POST /route-notices` | park | 补录线路通告（如 `lift_closed`） |
| `POST /support-checks` | volunteer | 登记现场支持实际提供方与兑现状态 |

业务拒绝返回 409 并带 `reasons` 代码，例如 `delegate_not_authorized`、`support_unavailable`、`old_voucher_pending`、`visit_started`、`vouchers_outstanding`、`cross_agency_forbidden`、`segment_already_entered`。

### 业务规则落点

- **代理权限**：`guardians` 窗口左闭右开 `[from,to)`；换约请求按 `requested_at` 校验提出人，家庭查询与取消/换照护按操作时点校验办理人“当前仍有代理权限”。F1 的窗口在 2026-12-18T00:00 结束，故 H1 被记为 `rejected`；F2 的 G2 有效，H2/H3 可评估。
- **资源核算**：`public_seats` 按人计，占用 = 每段 `1 + awards.companions`；`support_units` 按每个需同类支持的家庭计 1 组。换约目标场次必须支持类型匹配、未开场、未受线路通告影响且两类余量都够。W3 的 1 个支持单元被 Visit66（PK6，亲子 2 照护共 3 人）占用，所以 H2 指向 W3 不可确认；W4 有 2 单元，H3 可确认。
- **凭证与释放**：状态机 `issued → seen → entered / erased`。`seen` 表示闸机识别未放行，响应保留设备与观察时间作为“可能已被用过的范围”；已取消或被取代的旧段，在收到闸机 `erased` 回执或园方 `POST /passes/:ref/void` 之前继续占用席位与资源组（`release: pending_gate_receipt`）。明确作废后补传的 `entered` 不复活凭证，只记入 `conflicts`。
- **两段行程与线路变更**：首段 V1（W1/Hall，PK1）09:27 已到场；R1 通告 Tower 电梯检修（10:20）影响第二段 V2（W2，10:30），另有 MainCrew 的 `unavailable` 支持事实。家庭视图给出适用替代场次（W4）或可取消未完成段；`next_step` 随时间线在 `choose_session → await_park → change_companion / done` 之间变化。
- **核销与结算**：首段到场后访问核销；`sponsor_terms` 的 `percent_first` / `percent_next` 按各段实际 `entered` 消耗。Visit15 的 NPO-A 条款为 60/40：V1 到场消耗 60%，V2 作废改签到 W4 并到场后再消耗 40%；取消未完成段也不会把首段已消耗部分一笔全退。结算同时带出 `support_delivered`（VolunteerNorth）与 `support_unfulfilled`（MainCrew）。
- **名额改派**：仅当奖项下没有任何到场段（受益人未到场）且所有旧凭证均为 `entered` 或 `erased` 时 `reassignable`。A8 因 V1 已到场被拒（`visit_started`，已开访只能换照护人）；A9 在 PK6 作废前为 `vouchers_outstanding`，作废后 Dahlia 可把当轮份额改给 C77/C43，新奖沿用同一 `folio` 条款且机构不变；跨机构改派返回 403。
- **隐私最小化**：园方凭证与 roster 只有 `pass_ref/visit/seq/route/starts_at/party_size/support/state`；身体情况说明不进入本服务（`support` 只是场地备援用的需求简称）；家庭视图必须持当前有效授权，F3 不能查 C41 的 Visit15；赞助结算输出不含 `beneficiary`、`delegate` 等身份字段。换照护人只新增 guardian 授权记录，不要求重新提交受益人认定资料。

### 代码结构

- `src/domain.mjs`：纯规则（凭证状态、占用、评估、四种视图），不依赖 HTTP 与存储。
- `src/load.mjs`：从 `samples` 目录或资料服务 `/feeds` 装载九张来源表。
- `src/app.mjs`：`App` 持有来源表与派生日志，提供查询视图和办理命令。
- `src/server.mjs`：零依赖 `node:http` 接口与角色鉴权，可 `npm start` 运行。
- `test/domain.test.mjs`：以演练时间线逐条固化上述规则；`test/server.test.mjs`：HTTP 全流程与隔离；`test/sources.test.mjs`：原有资料契约测试。
