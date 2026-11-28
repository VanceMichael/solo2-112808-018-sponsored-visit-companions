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
