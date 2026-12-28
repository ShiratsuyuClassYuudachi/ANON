# ANON API 接口文档

基址：开发环境 `http://localhost:4000`，前端经 Vite 代理 `/api`。
除标注「公开」的接口外，均需请求头 `Authorization: Bearer <token>`。

## 通用约定

- 机器可读规范见 `docs/openapi.yaml`（OpenAPI 3.0，当前共 **285 个接口操作 / 213 条路径**，覆盖率经 `backend/scripts/check-openapi-coverage.ts` 双向校验）
- 请求/响应均为 JSON（文件上传/下载除外），`Content-Type: application/json`；JSON 请求体上限 2MB
- 后端 API 的成功和错误响应均设置 `Cache-Control: no-store` 与 `Vary: Authorization`，包括文件响应；静态资源不受此约定影响
- 无效 JSON 返回 400 `bad_request`；超过 2 MB 的 JSON 返回 413 `payload_too_large`，原始请求体不进入错误日志
- 健康检查：`GET /api/health`（公开）→ `{ ok: true }`
- 错误响应统一格式，HTTP 状态码 +  body：

```json
{ "error": { "code": "bad_request", "message": "人类可读信息" } }
```

- 常见 code：`bad_request`/`invalid_invite`(400)、`unauthorized`/`bad_credentials`/`invalid_refresh`/`invalid_launch_token`(401)、`forbidden`/`api_key_forbidden`/`api_key_wrong_project`/`api_key_required`(403)、`not_found`(404)、`email_taken`/`email_reserved`/`role_exists`/`role_in_use`/`already_done`/`conflict`(409)、`invite_gone`(410)、`file_too_large`/`payload_too_large`(413)、`rate_limited`/`trial_limit`(429)、`internal`(500)、`cron_disabled`(503)、`storage_full`(507)
- 时间字段均为 ISO 8601 字符串（如 `2026-08-01T10:00:00.000Z`），可空字段返回 `null`

### 认证凭证（两种 Bearer）

- **用户 JWT**：`POST /api/auth/login` 签发，15 分钟，refresh 轮换
- **API 密钥**：`anonk_` 前缀（OpenAPI 模式，见文末「OpenAPI」章）。项目域接口自动生效：密钥绑定单一项目（跨项目 403 `api_key_wrong_project`），权限 = 密钥 scopes ∩ 持有者实时角色权限。用户态接口（`/api/me`、`/api/admin`、`/api/push`、`/api/invites`、`/api/files`、项目创建与全量列表）整体拒绝密钥（403 `api_key_forbidden`）

## 数据类型

```ts
interface User { id: string; email: string; name: string; isSuperAdmin: boolean; contacts: { platform: string; value: string }[]; onboardedAt: string|null }
interface Role { name: string; permissions: string[] }  // 权限点见下
interface Member { userId: string; name: string; email: string; roleName: string }
type ProjectStatus = 'draft'|'preparing'|'active'|'settling'|'completed'|'archived'|'cancelled'
type HealthStatus = 'normal'|'attention'|'at_risk'|'critical'  // 计算口径见「风险预警」
interface ProjectSummary {
  id: string; name: string; description: string; status: ProjectStatus;
  startDate: string|null; endDate: string|null; myRole: string|null;
  currentStage: string;                       // 第一个未完成阶段名；全部完成/无阶段为 ''
  stageProgress: { completed: number; total: number };
  health: HealthStatus; todoCompletionRate: number; activeRiskCount: number;
}
interface QqGroup {
  groupOpenId: string;   // QQ 群 group_openid（项目成员可见，用于逐群配置/解绑寻址）
  types: string[];       // 订阅的精选消息类型（空数组 = 不接收通知）
  allowStageSignup: boolean; // 默认 false，允许本群全员提交待审核舞台节目
}
interface ProjectDetail {
  id: string; name: string; description: string; status: ProjectStatus;
  startDate: string|null; endDate: string|null; location: string; timezone: string;
  currentStage: string; stages: StageItem[]; roles: Role[]; createdBy: string;
  qqGroups: QqGroup[]; // 已绑定 QQ 群列表（逐群订阅的精选类型；空数组 = 未绑定）
  qqEnabled: boolean;    // 部署是否配置了 QQ 机器人凭证
}
interface TodoItem {
  id: string; title: string; category: string;
  assignees: { userId: string; name: string }[];
  externalAssignees: { externalMemberId: string; name: string; archivedAt: string|null }[];
  nodeAt: string|null; dueAt: string|null; remindAt: string|null;
  status: 'open'|'done'; note: string; createdBy: string; createdAt: string;
  completedAt: string|null; completedBy: string|null; completionNote: string|null;
  attachments: { id: string; filename: string }[];
  updates: { note: string; createdBy: string; createdByName: string; createdAt: string; attachments: { id: string; filename: string }[] }[];
}
interface FileMeta { id: string; filename: string; mime: string; size: number }
```

权限点全集：`project:manage`、`member:manage`、`role:manage`、`todo:create`、`todo:manage`、`todo:complete`、`file:upload`、`finance:manage`、`finance:add`、`materials:manage`、`accounts:manage`、`work:manage`、`announcement:manage`、`tools:manage`、`lostfound:manage`（`finance:manage` 起为第二阶段新增，`finance:add` 为财务权限拆分新增，`work:manage` 为现场任务单新增，`todo:create` 为待办流程优化新增，`announcement:manage` 为公告管理新增，`tools:manage` 为实用工具新增，`lostfound:manage` 为失物招领新增）。
`project:manage` 等价于拥有全部权限；超级管理员在所有项目中视为拥有全部权限。

预置角色：主办=全部权限；美工/宣发=`file:upload, todo:create, todo:complete, finance:add, lostfound:manage`；一般staff=`todo:create, todo:complete, finance:add, lostfound:manage`。既有项目的角色是创建时快照，通常不含新权限点；可经 `project:manage` 放行或在角色 Tab 勾选补全。例外：`lostfound:manage` 设计为默认授予所有角色，后端启动时自动为既有项目全部角色幂等补授。

---

## 认证

### POST /api/auth/register（公开）

注册。普通用户必须带有效邀请码；当数据库无任何用户且配置了 `SUPER_ADMIN_EMAIL` 且邮箱匹配时，可不带邀请码注册并自动成为超级管理员。

请求：`{ inviteCode?: string, email: string, name: string, password: string }`（password ≥ 8 位）
响应 201：`{ token: string, refreshToken: string, user: User }`
错误：400 `invalid_invite` / `bad_request`；409 `email_taken` / `email_reserved`（试用账号邮箱保留，见登录）

### POST /api/auth/login（公开）

请求：`{ email: string, password: string }`
响应 200：`{ token: string, refreshToken: string, user: User, trialExpiresAt?: string }`
错误：401 `bad_credentials`；400 `bad_request`（试用密码 < 8 位）；429 `trial_limit`

**试用模式**：邮箱等于 `TRIAL_EMAIL`（默认 `admin@test.com`，置空禁用）且未被真实用户占用时，按 `sha256(trial:<JWT_SECRET>:<password>)` 为 key 进入独立演示环境：首次登录即时播种一套演示数据（试用管理员 + 4 虚拟成员 + 项目「2026 秋季同人展」全模块数据），同密码 24h 内复用同一环境，到期由进程内清扫器（每 10 分钟）级联销毁；响应带 `trialExpiresAt`（ISO 时间）。试用密码要求 ≥ 8 位；活跃试用环境上限 50 个，超出返回 429。

### POST /api/auth/refresh（公开）

用 refresh token 换取新凭证对。refresh token 本身是凭证，无需 Authorization 头。每次刷新轮换：旧 refresh token 立即作废，返回新对；access token 有效期 15 分钟。

请求：`{ refreshToken: string }`
响应 200：`{ token: string, refreshToken: string, user: User }`
错误：400 `bad_request`（缺少 refreshToken）；401 `invalid_refresh`（无效/已过期/已轮换/已吊销）

### POST /api/auth/logout（公开）

吊销 refresh token（登出后该 token 不可再刷新）。无 token 时也返回成功。

请求：`{ refreshToken?: string }`
响应 200：`{ ok: true }`

> 限流：`/api/auth/*`（注册/登录/refresh/logout）每 IP 15 分钟最多 50 次，超出返回 429 `rate_limited`。

---

## 个人资料

### GET /api/me

响应 200：`{ user: User, trialExpiresAt: string | null, qq: { enabled: boolean, bound: boolean } }`（试用会话返回销毁时间，非试用恒为 `null`；`qq.enabled` = 部署已配置 QQ 机器人凭证，`qq.bound` = 当前用户已绑定 QQ）

### PATCH /api/me

请求（均可选）：`{ name?: string, contacts?: { platform: string, value: string }[] }`
响应 200：`{ user: User }`

### POST /api/me/onboarded

标记当前用户已完成新手引导。幂等：仅首次调用写入 `onboardedAt`（当前时间），重复调用不刷新时间戳。
响应 200：`{ user: User }`

### POST /api/me/qq-bind-code

生成 QQ 绑定码：6 位数字，10 分钟有效；同用户单一有效码，重复生成旧码作废。已绑定用户仍可生成；在 QQ 私聊机器人或目标群 @机器人 发送「绑定 XXXXXX」完成关联，个人码一次性消费，群内补绑保留已有私聊与其他群身份。
响应 201：`{ code: string, expiresAt: string }`
错误：503 `qq_disabled`（部署未配置 QQ 机器人凭证）

### DELETE /api/me/qq-binding

解绑当前用户的 QQ（清除 qqOpenId，幂等）。QQ 侧删除机器人好友（FRIEND_DEL 事件）也会自动解绑。
响应 200：`{ qqBound: false }`

---

## 超管后台（需 isSuperAdmin）

### POST /api/admin/invite-codes

请求：`{ code?: string }`（不传则自动生成 `ANON-XXXXXXXX`；自定义 code 最少 6 位）
响应 201：`{ id: string, code: string }`

### GET /api/admin/invite-codes

响应 200：`{ inviteCodes: { id: string, code: string, used: boolean, usedAt: string|null, createdAt: string|null }[] }`

### GET /api/admin/direct-invites

响应 200：`{ users: { id, name, email, isSuperAdmin, canIssueDirectRegisterInvite }[], projects: { id, name, allowDirectRegisterInvite }[] }`（列出非试用正式账号与正式活动及其免系统邀请码直注授权状态）

### PATCH /api/admin/users/:userId/direct-invite

请求：`{ enabled: boolean }` → 200 `{ user }`（授权/撤销指定账号签发免码直注链接的全局资格）

### PATCH /api/admin/projects/:projectId/direct-invite

请求：`{ enabled: boolean }` → 200 `{ project }`（授权/撤销指定活动签发免码直注链接的资格）

---

## 项目

### POST /api/projects

请求：`{ name: string, description?: string, startDate?: string, endDate?: string }`
响应 201：`{ project: ProjectDetail }`
创建者自动成为成员，角色为「主办」。

### GET /api/me/pending-actions（R1，登录用户 JWT + `rejectApiKey`）

跨活动「今天待我处理」工作台聚合。支持可选查询参数 `projectId`、`bucket`（`overdue_soon` / `confirm_me` / `waiting_others`）、`module`。按本人有效成员身份与实时权限并发聚合待办、现场排班、舞台报名/正式件/定稿回执、QQ 整理草稿、物料跟货破损与财务实付转款；无权限模块零数量泄露；单模块异常隔离并在 `degradedModules[]` 中上报。

### POST /api/projects/:id/clone/preview & POST /api/projects/:id/clone/apply（R2，登录用户 JWT + `rejectApiKey`）

从往届活动选择性复制筹备结构（可选模块：`stages` / `work` / `stage_signups` / `materials` / `physical` / `todos`）：
- `preview` 纯只读零写入，按活动时区日历日偏移换算新日期（标注早于今天的过期警告）并列出不复制的私密清单；
- `apply` 携带 `clientOpId` 幂等防重创建新活动，严禁复制成员、外部档案、联系方式、QQ 群绑定、财务流水、文件、旧报名行与公开令牌；实物在库/使用/损耗全归 0 且状态置 `planned`，新报名批次强制关闭对外报名。

### GET /api/projects

响应 200：`{ projects: ProjectSummary[] }`（仅自己参与的）

### GET /api/projects/:id

成员或超管可访问。
响应 200：`{ project: ProjectDetail, members: Member[], myRole: string, myPermissions: string[] }`（超管的 `myRole` 固定为「超级管理员」）

### PATCH /api/projects/:id

需 `project:manage`。
请求（均可选）：`{ name?, description?, startDate?, endDate?, status?: ProjectStatus, location?, timezone?, currentStage? }`（`startDate`/`endDate` 传空值清除）
响应 200：`{ project: ProjectDetail }`

### 角色

- **POST /api/projects/:id/roles**（需 `role:manage`）
  请求 `{ name: string, permissions: string[] }` → 201 `{ roles: Role[] }`；409 `role_exists`；400 未知权限点
- **PATCH /api/projects/:id/roles/:roleName**（需 `role:manage`；roleName 需 URL 编码）
  请求 `{ permissions: string[] }` → 200 `{ roles: Role[] }`
- **DELETE /api/projects/:id/roles/:roleName**（需 `role:manage`）
  → 200 `{ roles: Role[] }`；409 `role_in_use`（仍有成员使用）

### 人员与统一花名册

- **GET /api/projects/:id/people**（成员）
  返回统一「人员」花名册（合并已绑定成员、未绑定/待加入/已归档档案与有历史经济/关联记录的离项人员），含状态标签、角色、岗位分工与联系方式（离项人员脱敏不暴露邮箱/联系方式）。
- **PATCH /api/projects/:id/members/:userId**（需 `member:manage`）
  请求 `{ roleName?: string, duty?: string }` → 200 `{ members: Member[] }`；支持独立更新本活动岗位分工或调整角色（受角色权限子集与可见范围白名单防提权校验）；404 成员不存在
- **DELETE /api/projects/:id/members/:userId**（需 `member:manage`）
  → 200 `{ members: Member[] }`；400 不能移除自己；403 不能移除高权成员

### 预录入人员档案与专属邀请

无需账号即可先按岗位与分工建档，直接参与待办、现场排班、实物负责人与财务付款/均摊，后续可发专属链接自动绑定并归并。查看对项目成员开放，增删改与发邀请需 `member:manage` 或 `project:manage`（签发专属邀请拒收 API 密钥）。

- **GET /api/projects/:id/external-members**（成员）
  查询参数：`includeArchived`、`includeLinked`（默认只返回未归档且未关联的档案）→ 200 `{ externalMembers: ExternalMember[] }`
- **POST /api/projects/:id/external-members**（member:manage）
  请求 `{ name: string, roleName?: string | null, duty?: string, contacts?: {platform,value}[] }`（姓名必填，角色可空；非 `project:manage` 受可委派角色约束）→ 201 `{ externalMember: ExternalMember }`
- **POST /api/projects/:id/external-members/batch**（member:manage）
  批量录入预录入人员；支持 `Idempotency-Key` 幂等持久化重放（同键异摘要 409），返回逐行成功/失败明细与稳定原始行号。
- **PATCH /api/projects/:id/external-members/:memberId**（member:manage）
  请求（均可选）`{ name?, roleName?, duty?, contacts?, archived? }`；修改角色时自动作废旧专属邀请；归档保留历史任务、实物与财务记录，恢复若原角色已删自动清空 `roleName`。
- **POST /api/projects/:id/external-members/:memberId/invitation**（member:manage + `rejectApiKey`）
  为未绑定且已设角色的档案签发或重发专属邀请（每人最多 1 条有效，重发自动作废旧链接，固化角色权限快照；试用项目禁止免码直注）；响应 201 返回一次性链接 `/invite/person#<token>` 与 `allowsDirectRegister` 标记。
- **DELETE /api/projects/:id/external-members/:memberId/invitation**（member:manage + `rejectApiKey`）
  撤销当前有效专属邀请。
- **GET /api/projects/:id/external-members/:memberId/link-check**（member:manage）
  返回 `{ hasFinanceHistory, txCount, hasExplicitFinanceRule }`。档案有历史交易或显式规则时，首次手动关联必须传 `confirmFinanceMerge: true`。
- **POST /api/projects/:id/external-members/:memberId/link**（member:manage）
  请求 `{ userId: string, confirmFinanceMerge?: boolean }` → 200 `{ externalMember: ExternalMember }`；目标账号必须已加入本项目，复用统一单文档 CAS 绑定状态机；重复关联同账号幂等，改绑他人返回 409。
- **GET /api/projects/:id/work-sheet/external/:memberId**（`work:manage` 或 `project:manage`）
  返回该档案的任务单（已关联档案返回目标账号合并后的任务单）。

混合指派与覆盖：待办 `assigneeIds` / `externalAssigneeIds`、现场模块同名字段、实物 `responsibleExternalMemberId`（与 `responsibleId` 互斥，列表 `GET /api/projects/:id/physical/items` 支持按负责人归并筛选）及财务付款人 `payer` 与分摊 `allocation`（公款池、均摊、权重或具体金额）均支持混合身份；账号绑定后历史份额先按原明细算分再归并，离项保留债权债务。

### 邀请

- **POST /api/projects/:id/invites**（需 `member:manage`）
  请求 `{ roleName: string, targetUserId?: string, expiresInHours?: number }`（默认 72 小时，合法范围 1~720）
  响应 201：`{ token: string, url: "/invite/<token>" }`（前端拼 `location.origin + url` 发给对方）
  - 不传 `targetUserId`：开放链接，任何登录用户可接受（一次性）
  - 传 `targetUserId`：仅该用户可接受

### QQ 群通知

- **POST /api/projects/:id/qq-bind-code**（需 `project:manage`）
  生成项目 QQ 群绑定码（规则同个人绑定码；同项目同时只有一个有效码，多群顺序生成绑定即可）。把机器人拉进 QQ 群并 @机器人 发送「绑定 XXXXXX」完成关联；一个群同一时刻只属于一个项目，绑到新项目会自动从旧项目解除，同一项目重复绑定同群会将其类型配置重置为全选，并关闭舞台节目录入授权。
  响应 201：`{ code: string, expiresAt: string }`
  错误：503 `qq_disabled`
- **DELETE /api/projects/:id/qq-binding/:groupOpenId**（需 `project:manage`）
  按群解绑（从 `qqGroups` 移除该群，幂等）。QQ 侧把机器人移出群（GROUP_DEL_ROBOT 事件）也会自动解绑。
  响应 200：`{ qqGroups: QqGroup[] }`（解绑后的剩余绑定列表）
- **PATCH /api/projects/:id/qq-binding/:groupOpenId**（需 `project:manage`）
  配置单个群订阅类型与舞台授权。请求体：`{ types?: string[], allowStageSignup?: boolean }`，至少提供一项，未提供的设置保持原值。`types` 每个值须为精选 7 类之一（`milestone:approaching`、`todo:remind`、`todo:due`、`announcement:published`、`risk:new`、`incident:reported`、`weekly:report`），去重后整体覆盖；空数组 = 该群不接收通知。`allowStageSignup` 默认 false，true 时允许本群所有成员（含未绑定个人账号者）通过机器人提交待审核舞台节目；不扩大其他操作或私聊权限，确认保存时重新检查授权。
  响应 200：`{ qqGroups: QqGroup[] }`
  错误：400 `bad_request`（未提供设置、含非法类型或授权值非布尔）、404 `not_found`（该群未绑定）

群里只收订阅的精选类型（高频的指派/进度/完成/现场任务分配只发个人单聊不进群）。群里 @机器人 创建的待办会记录来源群，其节点/到期提醒只回来源群（来源群未订阅该提醒类型或已解绑时不发任何群）；其余待办提醒发到全部订阅群。

### 项目阶段

挂载于 `/api/projects/:id/stages`。变更类端点均需 `project:manage`，统一返回 `{ stages: StageItem[], currentStageIndex }`（stages 按 order 升序；`currentStageIndex` = 第一个未完成阶段的下标，全部完成为 -1）。「当前阶段」由完成态推导，无独立切换端点：标记完成即推进。

```ts
interface StageItem { id: string; name: string; order: number; completedAt: string|null; note: string }
```

- **GET /api/projects/:id/stages**（成员）
  响应 200：`{ stages: StageItem[], currentStageIndex: number }`
- **POST /api/projects/:id/stages**（需 `project:manage`）
  请求 `{ name: string, order?: number }`（不传 order 追加到末尾）。400 名称为空
- **PATCH /api/projects/:id/stages/reorder**（需 `project:manage`）
  请求 `{ orderedIds: string[] }`（全量 id，按新顺序）。400 orderedIds 须为非空数组
- **PATCH /api/projects/:id/stages/:stageId**（需 `project:manage`）
  请求 `{ completedAt?: string|null, note?: string }`（`completedAt: null` 取消完成）。404 阶段不存在
- **DELETE /api/projects/:id/stages/:stageId**（需 `project:manage`）
  删除后关联里程碑自动改为不关联阶段。409 `conflict`（至少需要保留一个阶段）；404 阶段不存在

---

## 里程碑

挂载于 `/api/projects/:id/milestones`，需项目成员身份；增删改与标记完成均需 `project:manage`。

```ts
interface MilestoneItem {
  id: string; title: string; date: string; description: string;
  stageId: string|null; stageName: string|null;   // 关联的项目阶段（可空）
  completedAt: string|null;
  createdBy: { userId: string; name: string };
}
```

- **GET /api/projects/:id/milestones**（成员）
  Query（均可选）：`from`、`to`（ISO 时间，按 `date` 闭区间过滤）。按 date 升序。
  响应 200：`{ milestones: MilestoneItem[] }`
- **POST /api/projects/:id/milestones**（需 `project:manage`）
  请求 `{ title: string, date: string, description?: string, stageId?: string }`。400 标题/日期为空或日期格式无效。
  响应 201：`{ milestone: MilestoneItem }`
- **PATCH /api/projects/:id/milestones/:milestoneId**（需 `project:manage`）
  请求字段同 POST（均可选），另可加 `completedAt: string|null`（`null` 取消完成）。404 里程碑不存在（含跨项目）。
  响应 200：`{ milestone: MilestoneItem }`
- **DELETE /api/projects/:id/milestones/:milestoneId**（需 `project:manage`）
  响应 200：`{ ok: true }`；404 不存在
- **POST /api/projects/:id/milestones/:milestoneId/complete**（需 `project:manage`）
  标记完成（`completedAt` = 当前时间；重复调用会刷新完成时间）。404 里程碑不存在。
  响应 200：`{ milestone: MilestoneItem }`

---

## 邀请接受

### GET /api/invites/:token

响应 200：`{ invite: { projectName: string, roleName: string, expiresAt: string, targeted: boolean } }`
错误：403 指定他人；404 不存在；410 `invite_gone`（已用/过期）

### POST /api/invites/:token/accept

响应 200：`{ ok: true, projectId: string }`（原子抢占消费，防止并发双消费）
错误：同 GET

### POST /api/public/invites/preview（公开，独立限流）

请求：`{ token: string }`
响应 200：脱敏预览 `{ projectName, roleName, name, duty, expiresAt, allowsDirectRegister }`（严禁暴露联系方式、邮箱或项目成员名单）

### POST /api/auth/register-with-invite（公开，认证级限流）

请求：`{ token: string, email: string, name: string, password: string, inviteCode?: string }`
响应 201：`{ token, refreshToken, user, projectId }`（按全局授权决定是否免填 `inviteCode`；单文档 CAS + `pending_invite`/`pending_bind` 原子提交，自动入项、绑定档案并带入预录入联系方式）

### POST /api/invites/preview-personal-authenticated（需登录 + `rejectApiKey`）

请求：`{ token: string }`
响应 200：已登录老账号查看待导入联系方式、当前 `profileVersion` 与是否已在项目内，用于知情勾选确认。

### POST /api/invites/accept-personal（需登录 + `rejectApiKey`）

请求：`{ token: string, importContacts?: boolean, expectedProfileVersion?: number }`
响应 200：`{ ok: true, projectId: string, contactsImported?: boolean }`（若已在项目内保留原有角色防降权并合并分工；联系方式同步在绑定提交后尽力执行，失败不回滚已完成的身份绑定）

---

## 文件

### POST /api/projects/:id/files

需 `file:upload`。`multipart/form-data`，字段名 `file`（单文件，≤20MB）。
响应 201：`{ file: FileMeta }`

### GET /api/files/:id

项目文件：该项目活跃成员或超管可下载（资源版本文件另过可见范围校验）；财务凭证附件（`purpose: 'finance_attachment'`）：需有效活跃成员（或超管）、所属交易仍存在，且为严格 `finance:manage` 或该交易创建者，删账同步清理凭证且无主受保护文件拒绝下载；个人文件（无项目归属，如 QQ 单聊聊天记录导出）：仅上传者本人或超管可下载。响应为文件流（`Content-Disposition: attachment`）。
错误：403 无权限；404 不存在

---

## 待办

均挂载在 `/api/projects/:id/todos`，需项目成员身份。

### GET /api/projects/:id/todos

Query（均可选）：
- `category=字符串`、`assignee=<userId>`、`externalAssignee=<externalMemberId>`（与 `assignee` 互斥，同时传返回 400）、`status=open|done`
- `sort=createdAt|dueAt|nodeAt`（默认 createdAt）、`order=asc|desc`（默认 desc）

响应 200：`{ todos: TodoItem[] }`

### POST /api/projects/:id/todos

需 `todo:create`（或 `project:manage`）。
请求：`{ title: string, category?: string, assigneeIds?: string[], externalAssigneeIds?: string[], nodeAt?: string, dueAt?: string, remindAt?: string, note?: string }`
`assigneeIds` 必须全部为项目成员，`externalAssigneeIds` 必须全部为本项目未归档的未注册成员档案，否则 400。
响应 201：`{ todo: TodoItem }`；403 无 `todo:create`

### PATCH /api/projects/:id/todos/:todoId

需 `todo:manage`。请求字段同 POST，另可加 `status: 'open'|'done'`（置 open 会清除完成信息）。
响应 200：`{ todo: TodoItem }`

### DELETE /api/projects/:id/todos/:todoId

需 `todo:manage`。响应 200：`{ ok: true }`

### POST /api/projects/:id/todos/:todoId/complete

权限：`todo:manage`，或「当前用户是指派人且有 `todo:complete`」。
`multipart/form-data`：`completionNote?`（文本）、`files`（可多文件，每个 ≤20MB）。
效果：`status=done`，记录完成人/时间/备注，文件入附件。
响应 200：`{ todo: TodoItem }`；409 `already_done`

### POST /api/projects/:id/todos/:todoId/updates

权限与完成相同：`todo:manage`，或「当前用户是指派人且有 `todo:complete`」。
`multipart/form-data`：`note?`（文本）、`files`（可多文件，每个 ≤20MB）。备注与附件至少其一非空，否则 400。
效果：向待办追加一条进度（不可编辑/删除），形成进度时间线；已完成待办返回 409（完成备注承载最终说明）。
响应 201：`{ todo: TodoItem }`；400 空内容 / 403 / 409 `already_done`

### 模板

- **GET /api/projects/:id/todos/template/export**（成员）
  响应 200：

```json
{
  "name": "项目名 待办模板",
  "exportedAt": "…",
  "anchorField": "start|end|export",
  "anchorDate": "…",
  "todos": [{ "title": "…", "category": "…", "note": "…", "nodeOffsetMs": -86400000, "dueOffsetMs": null, "remindOffsetMs": null }]
}
```

  offset = 原时间字段 − 项目锚点时间（毫秒，可为负）。

- **POST /api/projects/:id/todos/template/import**（需 `todo:manage`）
  请求：`{ template: <导出的 JSON>, anchor: "start"|"end", date: "2026-10-01" }`
  以 `date` 为新锚点批量生成待办（无指派人）。
  响应 201：`{ created: number }`

---

## 公告

挂载于 `/api/projects/:id/announcements`，需项目成员身份。管理类端点需 `announcement:manage`（`project:manage` 等价放行）；列表与确认成员即可。
可见范围 `visibility: { userIds: [], roleNames: [] }`：两数组均空 = 全员可见；非空仅列出的用户/角色可见（对管理者同样生效；超管不受限）。

```ts
interface AnnouncementItem {
  id: string; title: string; content: string;
  type: 'normal'|'important'|'emergency';
  isPinned: boolean; requireConfirmation: boolean;
  publishedBy: { userId: string; name: string };
  publishedAt: string; expiresAt: string|null;
  confirmedByMe: boolean;
}
```

- **GET /api/projects/:id/announcements**（成员）
  Query（均可选）：`page`（默认 1）、`limit`（默认 20，上限 50）、`includeExpired=true`（默认排除已过期）。
  排序：置顶优先，其后按发布时间倒序。按当前用户可见范围过滤（`total` 为当前用户可见总数，不泄露不可见公告数量）。
  响应 200：`{ announcements: AnnouncementItem[], total: number, page: number }`
- **POST /api/projects/:id/announcements**（需 `announcement:manage`）
  请求 `{ title: string, content?: string, type?: 'normal'|'important'|'emergency', isPinned?: boolean, requireConfirmation?: boolean, visibility?: Visibility, expiresAt?: string|null }`。
  重要/紧急公告发布时向可见范围内成员发通知。400 标题为空。
  响应 201：`{ announcement: { id: string, title: string } }`
- **PATCH /api/projects/:id/announcements/:announcementId**（需 `announcement:manage`）
  请求字段同 POST（均可选；`expiresAt: null` 清除过期时间）。404 公告不存在。
  响应 200：`{ ok: true }`
- **DELETE /api/projects/:id/announcements/:announcementId**（需 `announcement:manage`）
  同时删除全部确认记录。404 公告不存在。
  响应 200：`{ ok: true }`
- **POST /api/projects/:id/announcements/:announcementId/confirm**（成员，且在可见范围内）
  「我已知悉」确认，幂等不刷新时间戳。403 无权查看；404 公告不存在。
  响应 200：`{ ok: true, confirmedAt: string }`
- **GET /api/projects/:id/announcements/:announcementId/confirmations**（需 `announcement:manage`）
  按项目全体成员拆分为已确认/未确认两组。404 公告不存在。
  响应 200：`{ confirmed: { userId, name }[], unconfirmed: { userId, name }[] }`

---

## 工作台仪表盘

挂载于 `/api/projects/:id/dashboard`，需项目成员身份。汇总按权限裁剪：缺少 `project:manage`、`finance:manage` 和 `finance:add` 三项权限时 `summary.modules.finance` 为 `null`。

```ts
interface DashboardSummary {
  metrics: {
    todoCompletionRate: number; overdueCount: number; budgetUsageRate: number|null;
    pendingMaterialCount: number; workConfirmationRate: number; memberCount: number; activeRiskCount: number;
  };
  modules: {
    todos: { total: number; done: number; open: number; overdue: number; dueThisWeek: number; completionRate: number };
    finance: { ticketIncomeCents: number; incomeCents: number; expenseCents: number; profitCents: number } | null;
    materials: { totalResources: number; noVersionCount: number; recentCount: number } | null;
    work: { totalModules: number; totalRequired: number; totalAssigned: number; confirmedCount: number; shortageCount: number } | null;
  };
}
interface DashboardActionItem {
  id: string; sourceType: 'todo'|'work'; title: string; detail: string;
  dueAt: string|null; isOverdue: boolean; action: 'complete'|'confirm';
}
interface ScheduleGroup {
  date: string;   // YYYY-MM-DD
  label: string;  // 今天 / 明天 / MM-DD
  items: { id: string; sourceType: 'todo'|'work'|'project'|'milestone'; title: string; time: string; allDay: boolean }[];
}
interface DashboardPreferences {
  defaultView: 'personal'|'project';
  collapsedCards: string[]; hiddenCards: string[];
  scheduleRange: 7|30; cardOrder: string[];
}
```

- **GET /api/projects/:id/dashboard**（成员）
  聚合首屏数据。Query：`scheduleDays`（可选，日程天数；缺省用偏好的 `scheduleRange`，上限 30）。
  响应 200：

```json
{
  "summary": "DashboardSummary",
  "myActions": { "items": ["DashboardActionItem"] },
  "risks": { "risks": ["RiskItem（精简：不含 resolvedAt 与忽略字段）"], "health": "HealthStatus" },
  "schedule": { "groups": ["ScheduleGroup"] },
  "announcements": { "items": ["AnnouncementItem（当前用户可见，≤5 条）"] },
  "activities": { "items": ["ActivityItem（≤10 条）"] },
  "preferences": "DashboardPreferences"
}
```

- **GET /api/projects/:id/dashboard/summary**（成员）
  响应 200：`DashboardSummary`
- **GET /api/projects/:id/dashboard/my-actions**（成员）
  本人待办：指派给本人的未完成待办 + 未确认的现场任务；逾期优先，再按 dueAt 升序，无日期排最后。
  响应 200：`{ items: DashboardActionItem[] }`
- **GET /api/projects/:id/dashboard/schedule**（成员）
  Query：`days`（默认 7，上限 30）。
  响应 200：`{ groups: ScheduleGroup[] }`
- **GET /api/projects/:id/dashboard/preferences**（成员）
  无记录时返回默认值（`defaultView` 依权限默认为 `project`/`personal`）。
  响应 200：`DashboardPreferences`
- **PATCH /api/projects/:id/dashboard/preferences**（成员）
  请求（均可选）：`{ defaultView?: 'personal'|'project', collapsedCards?: string[], hiddenCards?: string[], scheduleRange?: 7|30, cardOrder?: string[] }`（卡片数组各截断至 20 条），幂等 upsert。400 值非法。
  响应 200：`DashboardPreferences`

---

## 项目动态

### GET /api/projects/:id/activities（成员）

项目动态时间线，按创建时间倒序。Query（均可选）：`limit`（默认 30，上限 50）、`before`（ISO 时间，取更早的翻页）、`sourceType`（按来源类型过滤）。
带权限门（`permissionGate`）的动态仅对拥有该权限点（或 `project:manage`）的成员可见。
响应 200：`{ activities: ActivityItem[], hasMore: boolean }`

```ts
interface ActivityItem {
  id: string; actor: { userId: string; name: string };
  type: string; message: string;
  sourceType: string; sourceId: string|null; createdAt: string;
}
```

---

## 风险预警

挂载于 `/api/projects/:id/risks`，需项目成员身份。风险由后端规则探测（`computeRisks`，相关数据变更后自动重算），按指纹去重；不再命中的风险自动转为 `resolved` 不再返回。接口只返回 `active` 与 `ignored` 状态的风险。

```ts
interface RiskItem {
  id: string; ruleCode: string; level: 'info'|'warning'|'critical';
  sourceType: 'todo'|'finance'|'material'|'work'; sourceId: string|null;
  title: string; description: string; status: 'active'|'ignored';
  firstDetectedAt: string; lastDetectedAt: string; resolvedAt: string|null;
  ignoredBy: string|null; ignoredUntil: string|null; ignoreReason: string|null;
}
```

`HealthStatus` 计算口径（仅按 `active` 风险）：有 critical → `critical`；≥2 个 warning → `at_risk`；有 warning 或 info → `attention`；否则 `normal`。

- **GET /api/projects/:id/risks**（成员）
  排序：级别 critical→warning→info，同级按最近检测时间倒序。
  响应 200：`{ risks: RiskItem[], health: HealthStatus }`
- **POST /api/projects/:id/risks/evaluate**（成员）
  立即重算全部风险规则后返回，响应同 GET。
- **POST /api/projects/:id/risks/:riskId/ignore**（需 `project:manage`）
  请求 `{ reason: string（必填）, ignoredUntil?: string }`。400 原因为空或风险非 `active`；404 不存在。
  响应 200：`{ risk: RiskItem }`
- **POST /api/projects/:id/risks/:riskId/restore**（需 `project:manage`）
  恢复已忽略的风险为 `active`（清除忽略人/期限/原因）。400 风险非 `ignored`；404 不存在。
  响应 200：`{ risk: RiskItem }`

---

## 定时提醒（运维）

提醒统一走通知管线（`services/notifications.ts`）：向收件人投递邮件 + Web Push + QQ 机器人三个渠道，单渠道失败仅记日志；仅在投递成功后写去重标记，失败下次扫描自动重试。

### POST /api/cron/reminders（公开路径，密钥保护）

请求头：`Authorization: Bearer <CRON_SECRET>`（环境变量配置；未配置返回 503 `cron_disabled`，不匹配 401）。
扫描所有 `status=open` 且 `remindAt <= now`（节点提醒）或 `dueAt <= now`（到期提醒）的待办，通知指派人；同时扫描 3 天内到期的未完成里程碑，通知项目管理者；每条待办每类提醒、每个里程碑只发一次（`ReminderLog` 去重）。
响应 200：`{ sent: number }`
用法示例：`curl -X POST -H "Authorization: Bearer $CRON_SECRET" http://localhost:4000/api/cron/reminders`（可挂系统 crontab 每分钟执行）

### POST /api/cron/weekly-report（公开路径，密钥保护）

鉴权同上。向活跃项目的管理者发送周报：本周完成待办数、新增风险数、当前阶段进度、下周里程碑；每项目每周只发一次（`WeeklyReportLog` 去重）。
响应 200：`{ sent: number }`

---

## 推送订阅（Web Push）

均挂载在 `/api/push`，需登录。配置 `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`（及可选 `VAPID_SUBJECT`）后，通知事件除邮件外同时向用户已订阅设备推送；未配置时推送渠道静默禁用。设备离线超过 1 天（TTL 86400s）的推送放弃投递，返回 404/410 的失效订阅自动清除。

### GET /api/push/config

响应 200：`{ publicKey: string | null }`（VAPID 公钥；未配置为 `null`，前端据此隐藏订阅入口）

### POST /api/push/subscription

请求：`{ endpoint: string, p256dh: string, auth: string, userAgent?: string（≤300 字） }`
`endpoint` 必须是 https（或 localhost http）；`p256dh`/`auth` 须为 URL-safe base64。同一用户同一 endpoint 幂等 upsert（浏览器重订阅时更新密钥）；每用户最多保留 20 条订阅，超出淘汰最旧。
响应 200：`{ ok: true }`
错误：400 `bad_request`（endpoint 非法 / 密钥格式不符）

### DELETE /api/push/subscription

请求：`{ endpoint: string }`（仅删当前用户名下的该订阅）
响应 200：`{ ok: true, removed: number }`

---

## QQ 机器人通知

配置 `QQ_BOT_APP_ID` / `QQ_BOT_APP_SECRET`（QQ 开放平台 Bot API v2，可选 `QQ_BOT_SANDBOX=true` 走沙箱）后启用第三通知渠道；未配置时静默禁用。事件接收走 **webhook 回调**（下节），覆盖绑定流程、解绑清理、群@/单聊 AI 录单与录入会话，以及聊天记录导出。

- **个人单聊**：成员在「个人资料」页生成绑定码，QQ 私聊机器人发送「绑定 XXXXXX」；绑定后收到全部发给自己的通知，也可直接私聊发送任务描述建待办（归属多个活跃项目时回复序号选择）。QQ 侧删除好友或站内解绑即解除。
- **项目群（支持多群）**：管理者在项目「设置」页生成绑定码，机器人拉进群后 @机器人 发送「绑定 XXXXXX」；每个群可独立勾选接收精选 7 类通知（里程碑临近、待办节点/到期提醒、重要/紧急公告、新风险、现场异常、周报），群@来源待办的提醒仅定向回来源群。
- **群@ AI 录单**：已绑定项目的群里，成员 @机器人 直接发任务描述（如「周五前把海报送到印刷店」），AI（OpenAI 兼容接口，`AI_API_KEY`/`AI_BASE_URL`/`AI_MODEL`，默认 DeepSeek `deepseek-v4-flash`）解析为待办自动建单；@ 的群成员经三层身份对照（群 member_openid → union_openid → 昵称唯一匹配）映射为项目成员自动指派。成员在群里发「绑定 XXXXXX」（个人绑定码）可写入群 openid 对照表，让 @ 指派稳定命中。未配置 `AI_API_KEY` 时该功能静默禁用。
- **聊天记录导出**：已绑定用户单聊合并转发（102）或使用「开始导出 / 结束导出」收集模式，以及已绑项目群引用转发 @机器人 发送「导出」，均渲染为 UTF-8 BOM Markdown 写入 `File`（单聊为无 `projectId` 的个人文件，群导出归属本群绑定项目），被动回复 `/dl/:id` 下载链接（最终经 `GET /api/files/:id` 鉴权下载）。
- 通知为纯文本（`msg_type=0`），配置 `PUBLIC_BASE_URL` 后消息末尾附「查看」链接；绑定确认走被动回复（不占主动消息额度）。
- 投递韧性：单目标失败仅记日志；有目标且全部失败时本次投递视为失败（cron 不写去重标记，下轮重试）。
- 管理端前提：机器人需勾选「单聊/群聊消息事件」订阅并**配置 webhook 回调地址后发布**；群主动消息需单独开通「主动消息」权限（开通有数分钟生效延迟）。

绑定/解绑接口见「个人资料」与「项目 · QQ 群通知」节。

**文本帮助指令**：通过既有消息事件发送「帮助」「菜单」「help」或 `/help`，可附主题（如「帮助 报名」；主题为绑定、待办、报名、记账、物料、导出）。群内需 @机器人；菜单不依赖个人/项目绑定或 AI。帮助通过原消息 `msg_id` 被动回复，加好友/入群菜单使用 `event_id`，不会改变 HTTP ACK 契约，也不会清除或续期已有录入草稿。转发、引用、附件说明继续走既有流程。

QQ 消息入口同时支持舞台报名、文字记账与物料上传，不新增 HTTP 端点。报名及账目需预览确认，分别复用舞台报名和财务列表读取；物料保存到既有资源/版本/文件模型。个人权限分别为 `tools:manage`、`finance:add` 或 `finance:manage`、`materials:manage`（`project:manage` 可放行）。群舞台授权只允许提交待审核节目，不能用于物料、财务或私聊操作。完整指令与会话限制见 [功能指南](features.md#qq-机器人通知)。

### POST /api/qq/webhook（公开路径，Ed25519 验签）

QQ 开放平台事件回调入口。管理端配置回调地址 `https://<域名>/api/qq/webhook`（仅支持 443/8443/80/8080 端口），配置时平台发送 op=13 验证请求，服务端以 appSecret 派生的 Ed25519 私钥对 `event_ts + plain_token` 签名回包。
事件帧（op=0）逐请求验签：`X-Signature-Ed25519`（hex）+ `X-Signature-Timestamp` 头，签名体为 `timestamp + 原始 body`；验签通过且事件未重复（消息事件按 `d.id`、其余按帧 `id` 去重）后立即返回 200，业务处理异步进行（回包窗口短，AI 解析最长 30s+）。

请求：`{ op: 13|0, t?: string（事件名）, id?: string（帧 id）, d?: object }`
响应 200：op=13 时 `{ plain_token: string, signature: string }`；op=0 时 `{ opcode: 12 }`（HTTP Callback ACK）
错误：400 `bad_request`（body 非 JSON / 缺 plain_token/event_ts）、401 `invalid_signature`、404 `qq_disabled`（QQ 未配置）

---

## 财务（第二阶段）

均挂载在 `/api/projects/:id/finance`，需项目成员身份（超管不受限）。
金额在接口内部一律为**整数分**（`amountCents` / `ticketPriceCents`）；创建/编辑时以元（最多两位小数）提交，服务端转换为分。

### 权限与数据类型

- `finance:manage` 可管理全部账目与门票、配置规则、试算及导出结算。API 密钥须同时具有对应 scope 和持有者的实时权限。
- 仅有 `project:manage` 的登录用户可管理全部账目和门票，导出未筛选的收支明细。该放行范围不适用于 API 密钥。
- `finance:add` 可记账和管理本人创建的账目。凭证仅向持有财务管理权限的登录用户或账目创建者展示。

完整响应字段见 [OpenAPI](openapi.yaml) 的 `TransactionItem`、`FinanceSummaryV2` 与 `FinanceRuleSetView`。

- `schemaVersion: 2` 账目使用 `payer` 表示付款人或收款人。人员引用为 `{ kind: 'user' | 'external', id }`，响应另含显示名和人员状态。
- 收入的 `allocation` 为 `null`。支出使用 `{ mode, entries }`。公款池 `pool` 的明细为空。指定均摊 `equal` 每项提供 `person`，按权重 `weighted` 加传 `weightUnits`（10000 表示 1 份），按金额 `amount` 加传 `amountCents`（每人至少 1 分，合计必须等于总金额）。
- 旧响应字段 `splitAmong` 在纯账号均摊时为账号数组，收入和公款池为 `[]`，其余情况为 `null`。新客户端应读取 `allocation`。

### 净额与建议转账口径

- 门票收入视为项目公款，不挂在任何成员名下
- expense 由付款人垫付（净额 +金额）；指定分摊的支出按各自份额扣减净额，不再计入公款支出
- income 视为付款人代收款（净额 −金额）
- 公款池扣除刚性固定补贴后的可分配盈亏 `R = 门票 + 记账收入 − 公款支出 − 总固定补贴`
- 盈利按参与分账成员的 4 位小数定点权重经对称最大余数法精确到分分配；亏损先排除「不承担亏损」成员，再对「亏损上限」成员执行精确整数交叉乘水填充分配，超出全部担亏能力的亏损按原始参与权重回退分摊并标记预警
- 严守资金守恒 `Σ N_i + unallocatedCents = T`，并分离输出成员间转账、当前可执行公款拨付、待筹资应付（资金缺口）与需缴回项目公款

### GET /api/projects/:id/finance

账目列表 + 汇总（任一项目成员）。
- 严格 `finance:manage`（超管与显式含该权限/scope 者）：返回全部账目及完整结算（含 `perPerson`/`perUser` 拆解、转账、公款拨付、待筹资应付、超限预警与规则冲突提示）；
- 仅 `project:manage` 的登录用户（无 `finance:manage`）：返回全部账目与基础经营指标（门票/收入/支出/经营结余），不返回逐人净额与转账/拨付；
- 仅 `finance:add`：仅见自己添加的账目，`summary` 为 `null`。

### POST /api/projects/:id/finance/check-similar（需要记账或管理权限）

按「同项目 + 近 48 小时 + 同类型 + 同金额 + 同付款人（解析外部成员绑定）」检索最多 5 笔相似账目，返回 `{ similar }` 非阻断提示；非财务管理者仅检索本人创建的账目，不泄露他人数据。

### POST /api/projects/:id/finance（需要记账或管理权限）

新建账目（支持 JSON 与 `multipart/form-data` + 最多 10 个凭证附件）。必须提供 `payer` 或兼容字段 `payerUserId`，表单上传时将 `payer` 和 `allocation` 编码为 JSON 字符串。支持账号与档案混合选择、结构化分摊 `allocation: { mode: 'pool'|'equal'|'weighted'|'amount', entries }`（兼容旧 `splitAmong`）与可选 `attachmentDeferred`（稍后补凭证，已有附件时自动清为 `false`）；响应带 `schemaVersion: 2`、`version`、`auditCount` 与 `attachmentDeferred`。

### POST /api/projects/:id/finance/:txId/attachments（需要可编辑该账目权限）

向原账目补传 1~10 份凭证（`multipart/form-data`，字段 `files` 与可选 `reason`）。前置鉴权先于 multer 执行：财务管理者可补任意账目，仅 `finance:add` 仅可补本人创建账目（他人返 403）。复用 `finance_attachment` 存储与归属，自动清除 `attachmentDeferred`、递增 `version` 并写入 `action: 'attach'` 审计；失败仅清理本次上传文件，绝不新建账目。返回 `201 { transaction, addedAttachments }`。

### DELETE /api/projects/:id/finance/:txId/attachments/:fileId（需要可编辑该账目权限）

从原账目移除指定凭证附件（可选 `{ reason? }`），立即标记 `pendingDeleteAt` 并清扫存储（原 `/api/files/:fileId` 链接立即失效），写入 `action: 'detach'` 审计且仅留存文件名元数据（绝不暴露下载 ID）。返回 `200 { transaction }`。

### GET /api/projects/:id/finance/:txId/audits（需要可查看该账目权限）

返回单笔账目的更正与凭证变动时间线 `{ audits }`（财务管理者可查全部账目，仅 `finance:add` 仅可查本人创建账目，他人返 403），包含 `action`（`amend` / `attach` / `detach`）、`fromVersion` / `toVersion`、`changes[{ field, before, after }]`、`reason`、`operatorName` 与 `createdAt`。

### PATCH /api/projects/:id/finance/:txId（需要记账或管理权限）

编辑与更正账目（JSON，字段均可选，支持修改金额、类型、备注、付款人、`allocation` 与 `attachmentDeferred`）。传入 `expectedVersion` 时执行乐观锁校验，版本不一致返回 `409 tx_version_conflict` 并附带 `latestTransaction`；带 `expectedVersion` 修改金额/类型/付款人/分摊时必填 `reason`（缺省返回 `400 reason_required`）；实质变更会递增 `version` 并落库一条 `TransactionAudit` 记录。旧 `splitAmong` 编辑权重或具体金额分摊返回 409 `legacy_split_conflict`，编辑含档案的均摊返回 409 `legacy_allocation_incompatible`；新 `allocation.entries` 重复身份返回 400 `duplicate_split_person`；指定金额模式修改总金额须同步校验明细之和等于总额。

### DELETE /api/projects/:id/finance/:txId（需要记账或管理权限）

删除账目并同步清理关联的 `finance_attachment` 凭证文件、对象存储与该账目的 `TransactionAudit` 记录（失败进入可重试清理队列）。

### PATCH /api/projects/:id/finance/ticket（需要管理权限）

设置多票种（0~20 个）或兼容旧单票格式，实时计入汇总。

### GET /api/projects/:id/finance/rules（严格 `finance:manage`）

返回项目级单文档 `FinanceRuleSet` 的 `revision`、全员当前有效分账规则与 `source`（`default`/`explicit`）、离项/归档显式规则告警及绑定产生的 `conflicts` 列表。

### PUT /api/projects/:id/finance/rules（严格 `finance:manage`）

带 `expectedRevision` 保存提交的规则，未提交的人员保持原配置（并发冲突返回 409 `rule_revision_conflict`）；服务端与旧规则逐项对比，仅实质变更或显式标记的条目置 `source: 'explicit'`。

### POST /api/projects/:id/finance/preview（严格 `finance:manage`）

提交未保存的草稿分账规则，实时试算完整结算结果、逐人算式拆解与超限/资金缺口预警（不落库）。

### POST /api/projects/:id/finance/rules/conflicts/:conflictId/resolve（严格 `finance:manage`）

带 `expectedRevision` 单文档 CAS 逐项解决账号绑定产生的显式规则冲突（选择保留账号规则或档案规则）。

### GET /api/projects/:id/finance/export

`scope=transactions`（默认）导出收支明细，`scope=settlement` 导出结算拆解表。按人员筛选用 `personKind=user|external` 和 `personId`，兼容 `userId`。人员筛选及结算导出均需严格 `finance:manage`。结算表过滤后仍含项目公款汇总（财务内部总表，勿直接发给个人）。响应为 UTF-8 带 BOM 的 CSV，内置表格公式注入防护。

### GET /api/projects/:id/finance/snapshots & POST /api/projects/:id/finance/snapshots（F2）

- `GET`：严格 `finance:manage` 返回全量快照元数据、最新快照、变脏检测 `dirtyState` 与保存前检查清单 `precheck`；普通成员仅返回本人出现在快照中的版本号、标题与本人净额（严禁泄露他人和公款汇总）。
- `POST`（严格 `finance:manage` + `rejectApiKey`，仅有 `project:manage` 返 403）：固化保存第 N 版只读结算快照 `{ title?, note?, expectedRuleRevision? }`；存在未裁决绑定规则冲突返回 `409 unresolved_rule_conflicts`。

### GET /api/projects/:id/finance/snapshots/:ver（F2，严格 `finance:manage`）

返回指定版本只读快照及与上一版的逐人差额拆解 `diffFromPrevious`。

### GET /api/projects/:id/finance/snapshots/:ver/statements/:personKey（F2）

生成严格字段白名单的脱敏个人对账单（支持 `?format=json|text|csv`，兼容 `u:<id>` / `user:<id>`）。仅包含本人垫付、代收、指定分摊本人承担额、个人结算拆解与本人结清说明，严禁含他人净额、全员名单、项目总收支或公款余额。严格 `finance:manage` 可查任意人员；普通成员仅可查本人（查他人返 403）。

### GET/POST /api/projects/:id/finance/transfers & POST .../confirm|dispute|reverse（F3）

独立于 `Transaction`（绝不计入经营成本），记录展后实付结清转款：
- `GET /transfers`：严格 `finance:manage` 返回全量转款与 `reconciliation`（剩余净额 `R_p = N_p - I_p + O_p`、公款实时剩余现金、超付/争议 `needsReview` 警示与最小化剩余建议转账）；普通成员仅返回本人相关转款与本人剩余净额摘要。
- `POST /transfers`（严格 `finance:manage` + `rejectApiKey`）：携带 `clientOpId` 幂等登记转款，支持 `multipart/form-data` 上传回执凭证（`File.purpose = 'finance_transfer'`，仅财务及双方本人可下载）。
- `POST /transfers/:tid/confirm`（`rejectApiKey`）：收款人本人自助确认收讫（`mode: 'self'`）或财务代记收讫（`mode: 'proxy'`，必填 `sourceNote`），重复确认幂等，已冲销返 409。
- `POST /transfers/:tid/dispute`（`rejectApiKey`）：转款双方本人或财务提交异议（必填 `reason`），暂不抵扣剩余余额并标需财务核对。
- `POST /transfers/:tid/reverse`（严格 `finance:manage` + `rejectApiKey`）：禁止硬删除误录转款，冲销（必填 `reason`）置为 `reversed` 并恢复剩余余额。

---

## 物料管理（第二阶段）

均挂载在 `/api/projects/:id/materials`，需项目成员身份。查看类操作项目成员即可，增删改需 `materials:manage` 权限。

### 可见范围（visibility）

```ts
interface Visibility { userIds: string[]; roleNames: string[] }
```

- 空（两个数组均为空）= 不限制，走权限点判定。
- 非空 = 仅列出的用户或角色可见；**可见范围优先于权限点**；超级管理员不受限。
- 资源的 visibility 优先于所属类型的 visibility（资源非空用资源的，否则用类型的）。
- 列表接口直接过滤不可见项；单项获取/下载不可见资源返回 403 `forbidden`。

### 数据类型

```ts
interface ResourceTypeItem { id: string; name: string; parentId: string | null; visibility: Visibility }
interface ResourceItem {
  id: string; typeId: string; name: string; description: string;
  visibility: Visibility; latestVersion: number; hasPreview: boolean; createdAt: string;
}
interface ResourceVersionItem {
  version: number; note: string; hasPreview: boolean;
  createdBy: string; createdAt: string;
  file: { id: string; filename: string; mime: string; size: number } | null;
}
```

### 资源类型

类别最多两层：`parentId` 为 null 表示一级类别，否则指向所属一级类别。子类别相同时可同时挂资源，资源直接放在哪个类别就只属于哪个类别。

- **GET /api/projects/:id/materials/types**（成员）
  列出可见类型。响应 200：`{ types: ResourceTypeItem[] }`；不可见父类别只返回子类别本身，不额外暴露父类别名称。
- **POST /api/projects/:id/materials/types**（materials:manage）
  请求 `{ name: string, parentId?: string | null, visibility?: Visibility }` → 201 `{ type: ResourceTypeItem }`
  `parentId` 省略或 null 建一级类别；传一级类别 ID 建子类别。父类别须可见；不允许第三层（400）。
- **PATCH /api/projects/:id/materials/types/:typeId**（materials:manage）
  请求（均可选）`{ name?: string, parentId?: string | null, visibility?: Visibility }` → 200 `{ type: ResourceTypeItem }`
  `parentId` 省略保留归属；null 提升为一级类别；一级类别 ID 表示移动为该类别子类。禁止自身作上级、跨项目归属和第三层；含子类别的一级类别不能降为二级。
- **DELETE /api/projects/:id/materials/types/:typeId**（materials:manage）
  → 200 `{ ok: true }`；400 类型下仍有资源或子类别

### 资源

- **GET /api/projects/:id/materials**（成员）
  列出可见资源（可见范围按资源 → 子类别 → 一级类别取第一个非空）。查询参数：`typeId`（按类别精确筛选，一级与子类别都可直接放资源）、`includeChildren`（配合 `typeId`，true 时含该类别直属资源及其子类别资源，省略或 false 仅直属）。响应 200：`{ resources: ResourceItem[] }`
- **POST /api/projects/:id/materials**（materials:manage）
  请求 `{ typeId: string, name: string, description?: string, specGroup?: string, specTag?: string, externalSourceKey?: string, uploadId?: string, visibility?: Visibility }`；也可用 multipart/form-data 附带 `file`（≤1GB）与 `note`（首版本备注）。`file` 与 `uploadId` 不能同时提交，位图自动生成 WebP 缩略预览并计算 `sha256`、`width`/`height` 与 `source`。
  大文件先用 `POST /materials/uploads` 建会话、按 8MB 分片上传，完成后把 `uploadId` 交给本接口消费（一次性，仅本人同项目可用）。
  响应 201：`{ resource: ResourceItem }`；400 名称为空/类型不存在/同时提交 file 与 uploadId。
- **GET /api/projects/:id/materials/:resourceId**
  响应 200：`{ resource: ResourceItem }`；不可见返回 403
- **PATCH /api/projects/:id/materials/:resourceId**（materials:manage）
  请求（均可选）`{ name?, description?, typeId?, specGroup?, specTag?, externalSourceKey?, visibility? }` → 200 `{ resource: ResourceItem }`
- **DELETE /api/projects/:id/materials/:resourceId**（materials:manage）
  删除资源及其全部版本与文件。若存在未取消的关联送印/交付批次拒绝删除并返回 409 `referenced_by_delivery`。响应 200：`{ ok: true }`

### 版本

- **POST /api/projects/:id/materials/:resourceId/versions**（materials:manage）
  multipart 上传新版本，字段：`file`（必填，≤1GB）、`note`（可选）；也可改用 JSON `{ uploadId }` 消费完整分片会话（与 file 二选一）。版本号自动递增并成为当前版。
  mime 命中位图白名单（png/jpeg/webp/gif）时自动生成 WebP 缩略预览（宽 ≤800px，体积 ≤100KB，存 `uploads/previews/`）。
  响应 201：`{ version: ResourceVersionItem }`
- **GET /api/projects/:id/materials/:resourceId/versions**（成员 + 可见范围）
  按版本号倒序。响应 200：`{ versions: ResourceVersionItem[] }`
- **DELETE /api/projects/:id/materials/:resourceId/versions/:version**（materials:manage + 可见范围）
  删除指定历史版本及其文件；若该版本被未取消的送印/交付批次锁定引用，返回 409 `referenced_by_delivery`。响应 200：`{ ok: true }`
- **GET /api/projects/:id/materials/:resourceId/versions/:version/download**（成员 + 可见范围）
  下载指定版本原文件。响应 200：文件流（`Content-Disposition: attachment`）
- **GET /api/projects/:id/materials/:resourceId/versions/:version/preview**（成员 + 可见范围）
- **GET /api/projects/:id/materials/:resourceId/preview**（成员 + 可见范围，取最新版本）
  指定/当前版本的预览。响应 200：有缩略预览回 `image/webp`；无预览但文件 mime 命中内联白名单（位图 / `application/pdf` / `text/markdown` / `video/mp4` / `video/webm` / `video/quicktime` / `audio/mpeg` / `audio/wav` / `audio/ogg`，另 `.md`/`.markdown` 扩展名兜底 `text/plain` 或空 mime）回原始文件流；否则 404 `not_found`。
  `hasPreview`（ResourceItem/ResourceVersionItem）语义 = 预览接口将返回 200。

### 分片上传（大文件）与统一批量预览入库

单文件最大 1GB，按 8MB 分片串行上传；会话绑定当前用户与项目，每人同时最多 3 个进行中活跃上传，单批最多暂存 50 个已完成待确认文件，中断暂存文件 24 小时后回收，服务重启需重传。

- **POST /api/projects/:id/materials/uploads**（materials:manage，支持符合作用域交集的 `anonk_` 密钥）
  请求 `{ filename: string, mime?: string, size: number }` → 201 `{ uploadId: string, chunkSize: 8388608 }`
  错误：400 文件名/大小无效、413 `file_too_large`（>1GB）、429 `upload_limit`（活跃会话超 3 或暂存完成超 50）
- **PUT /api/projects/:id/materials/uploads/:uploadId**（materials:manage）
  multipart `offset`（已确认字节数，首片 0）+ `file`（当前分片 ≤8MB）→ 200 `{ received: number }`
  必须按偏移顺序串行；偏移不匹配或会话占用 409（`upload_offset` / `upload_busy`），分片长度错误 400
- **DELETE /api/projects/:id/materials/uploads/:uploadId**（materials:manage）
  → 200 `{ ok: true }`，删除会话与暂存文件并释放名额；已消费或已取消 404

完成后可将单个 `uploadId` 交给 `POST /materials` / `POST /materials/:resourceId/versions` 直传消费，或将整批 `uploadId` 交给下方批量预览引擎：

- **POST /api/projects/:id/materials/batches/preview**（materials:manage，支持符合作用域交集的 `anonk_` 密钥）
  请求 `{ defaultTypeId?, defaultNote?, source?: 'web_batch' | 'qq' | 'api_key', files: [{ uploadId, resourceId?, typeId?, externalSourceKey?, specGroup?, specTag?, name? }] }`（1–50 个已完成暂存文件）→ 201 `{ batch }`。仅在调用者可见范围内检索匹配（绝不泄露不可见保密资料），按 `sha256` 去重 → 显式 `resourceId` → `externalSourceKey` → 归一化名称/分类/图片尺寸规格返回四态分类：`create`、`append_version`、`skip_duplicate`、`ambiguous`（跨分类重名强制待人工选定，绝不自动覆盖）。会话 24 小时 TTL。
- **GET /api/projects/:id/materials/batches/:batchId**（materials:manage，仅发起人）
  → 200 `{ batch }`
- **GET /api/projects/:id/materials/batches/:batchId/rows/:rowId/preview**（materials:manage，仅发起人）
  → 200 暂存稿件 WebP 缩略图，供前端新旧缩略图并排对照。
- **POST /api/projects/:id/materials/batches/:batchId/commit**（materials:manage，仅发起人，支持 `anonk_`）
  请求 `{ clientOpId?, defaultNote?, onlyUnambiguous?, rows?: [{ rowId, action?, typeId?, resourceId?, expectedCurrentVersion?, name?, note?, specGroup?, specTag?, externalSourceKey? }] }` → 200 `{ deduplicated, batch, results }`。带 `clientOpId` 幂等；他人抢先追加版本时仅冲突行退回 `version_conflict`（附 `latestVersion` 并保留暂存文件），其余无争议行正常落库；每行返回 `{ rowId, status, resourceId?, versionId?, version?, sha256?, latestVersion?, error? }`。
- **POST /api/projects/:id/materials/batches/:batchId/retry**（materials:manage，仅发起人，支持 `anonk_`）
  请求同 `/commit`，仅重试 `failed` / `version_conflict` 或 `rows` 中显式指定行，已提交行保持幂等只读。
- **DELETE /api/projects/:id/materials/batches/:batchId**（materials:manage，仅发起人）
  → 200 `{ ok: true, batch }`，取消批次并清理所有未落库暂存文件。

前端说明：「物料」Tab（`MaterialsTab.tsx`）提供文件资料两级分类联动筛选、规格组快速归集筛选与默认折叠的等高资料卡片（80×80 小图 + 可选规格组/规格标签徽标）；管理者可点击「批量上传 / 换稿」打开 `MaterialBatchUploadDialog.tsx`（浮动居中宽弹层，3 并发分片暂存、四态智能匹配预览表、新旧缩略图并排对照、规格组归集与版本冲突单行重试）。展开详情后可查看描述、文件名、版本下拉与下载。上传新版本、可见范围与删除在卡片管理菜单中，可见范围使用居中表单弹层。预览图与原图均需鉴权，前端使用 `AuthImg` 组件（fetch + Blob → objectURL）；点击小图打开按视口宽高等比缩放的原图，关闭按钮保持在屏幕内。非图片内联预览走 `AuthMedia`：PDF 用 iframe、音/视频用 `<video>`/`<audio>` 标签、Markdown 用 react-markdown 渲染（原始 HTML 按文本转义）；不可预览格式显示同尺寸占位，展开后查看文件名并下载。折叠、尺寸与预览弹窗均为前端展示行为，HTTP 契约不变。

---

## 实物清单

挂载于 `/api/projects/:id/physical`，需登录且为项目成员。查看类操作成员即可；增删改分类与物资条目、数量变动日志均需 `materials:manage`（`project:manage` 等价放行，超管不受限）。实物清单与文件资料相互独立，在「物料」Tab 内通过视图切换访问。

### 数据类型

```ts
type PhysicalItemStatus = 'planned' | 'in_stock' | 'in_use' | 'returned' | 'disposed';
interface PhysicalCategoryItem { id: string; name: string; order: number }
interface PhysicalItemItem {
  id: string; categoryId: string; name: string; spec: string; unit: string;
  plannedQty: number; onHandQty: number; usedQty: number; lostQty: number;
  status: PhysicalItemStatus;
  responsible: { userId: string; name: string } | null;
  location: string; tags: string[]; note: string;
  createdBy: string; createdAt: string; updatedAt: string;
}
interface PhysicalLogItem { id: string; type: string; qty: number; status: PhysicalItemStatus | null; note: string; operator: { userId: string; name: string }; createdAt: string }
interface PhysicalSummary {
  total: { planned: number; onHand: number; used: number; lost: number; count: number };
  byCategory: { categoryId: string; planned: number; onHand: number; used: number; lost: number; count: number }[];
}
```

状态含义：`planned` 计划中、`in_stock` 已入库、`in_use` 使用中、`returned` 已归还、`disposed` 已处置。

### 分类

- **GET /api/projects/:id/physical/categories**（成员）
  列出分类，按 order 升序。首次访问若项目无分类，自动填充默认 6 类（印刷品/设备器材/装饰布置/耗材文具/证件票券/其他）。响应 200：`{ categories: PhysicalCategoryItem[] }`
- **POST /api/projects/:id/physical/categories**（materials:manage）
  请求 `{ name: string }` → 201 `{ category: PhysicalCategoryItem }`
- **PATCH /api/projects/:id/physical/categories/:catId**（materials:manage）
  请求 `{ name?: string }` → 200 `{ category: PhysicalCategoryItem }`
- **DELETE /api/projects/:id/physical/categories/:catId**（materials:manage）
  → 200 `{ ok: true }`；分类下仍有物资时 400 `bad_request`
- **PATCH /api/projects/:id/physical/categories/reorder**（materials:manage）
  请求 `{ order: string[] }`（分类 id 数组，按新顺序）→ 200 `{ categories: PhysicalCategoryItem[] }`

### 物资条目

- **GET /api/projects/:id/physical/items**（成员）
  Query（均可选）：`categoryId`、`status`、`responsibleId`、`tag`、`sort=name|status|plannedQty`、`order=asc|desc`。响应 200：`{ items: PhysicalItemItem[] }`
- **POST /api/projects/:id/physical/items**（materials:manage）
  请求 `{ name: string, categoryId: string, spec?, unit?, plannedQty?, onHandQty?, usedQty?, lostQty?, status?, responsibleId?, location?, tags?: string[], note? }`。数量字段须为非负整数；`responsibleId` 须为项目成员。响应 201：`{ item: PhysicalItemItem }`
- **GET /api/projects/:id/physical/items/:itemId**（成员）→ 200 `{ item: PhysicalItemItem }`；跨项目 404
- **PATCH /api/projects/:id/physical/items/:itemId**（materials:manage）
  字段同 POST（均可选）；`responsibleId` 传 `null`/`""` 清除负责人。响应 200：`{ item: PhysicalItemItem }`
- **DELETE /api/projects/:id/physical/items/:itemId**（materials:manage）
  级联删除该物资的变动日志。响应 200：`{ ok: true }`

### 数量变动与日志

- **POST /api/projects/:id/physical/items/:itemId/log**（需 `materials:manage`）
  请求 `{ type: 'adjust_on_hand'|'adjust_used'|'adjust_lost'|'status_change', delta?: number, status?: PhysicalItemStatus, note? }`。数量类 `delta` 须为整数，结果不能为负；`status_change` 须带合法 `status`。每次成功记录一条日志（`status_change` 日志的 `status` 字段记录目标状态）。响应 200：`{ item: PhysicalItemItem }`
- **GET /api/projects/:id/physical/items/:itemId/logs**（成员）
  按时间倒序，最多 100 条。响应 200：`{ logs: PhysicalLogItem[] }`

### 汇总

- **GET /api/projects/:id/physical/summary**（成员）
  响应 200：`PhysicalSummary`，含总计与按分类聚合的计划/在库/使用/损耗/条目数。

### 送印 / 交付批次锁定与追溯（M2）

- **GET /api/projects/:id/physical/deliveries**（成员）
  查询参数可选：`resourceId`、`physicalItemId`、`kind`（`print_production` / `digital_release`）、`status`（`ordered` / `in_production` / `partially_received` / `completed` / `cancelled`）。返回 `{ deliveries }`；实时按资料可见范围与财务权限裁剪：不可见资料脱敏为「受限资料」且 `lockedFile: null`，无 `finance:manage` 权限时 `depositTransaction` 仅返回 `{ id: null, restricted: true, summary }`，且对财务管理者也不透出账目凭证附件。
- **POST /api/projects/:id/physical/deliveries**（materials:manage + 资料可见）
  请求 `{ kind?: 'print_production' | 'digital_release', resourceId, version, vendorName?, channel?, releaseAt?, specNote?, orderedQty?, receivedQty?, unit?, promisedAt?, responsible?, physicalItemId?, createPhysicalItem?, depositTransactionId?, note? }` → 201 `{ delivery }`。绑定 `depositTransactionId` 需具备财务管理权限。
- **GET /api/projects/:id/physical/deliveries/:deliveryId**（成员）
  → 200 `{ delivery }`（同样实时执行权限裁剪）
- **PATCH /api/projects/:id/physical/deliveries/:deliveryId**（materials:manage）
  更新状态、数量、供应方、工艺、交付日、负责人或关联实物/定金；状态变化与到期绝不自动生成财务尾款记录。→ 200 `{ delivery }`
- **POST /api/projects/:id/physical/deliveries/:deliveryId/upgrade**（materials:manage + 资料可见）
  处理「交付后有更新」两路径：`{ mode: 'revise_in_place' | 'reprint_batch', targetVersion, orderedQty?, reason?, vendorName?, channel?, specNote?, promisedAt?, note? }`。原单改版将旧版写入 `revisionHistory` 并返回 200；另开加印批次保持原单数量与定金不变并建独立新批次返回 201。
- **DELETE /api/projects/:id/physical/deliveries/:deliveryId**（materials:manage）
  仅允许彻底删除已取消（`cancelled`）批次，非取消态返 409 `delivery_not_cancelled`。→ 200 `{ ok: true }`

### 分批到货验收与差异结案（M3）

- **GET /api/projects/:id/physical/deliveries** 另支持查询参数 `needsAttention=true`（仅返回仍有未到货或未结案差异的批次），每条交付单附带 `progress` 五口径汇总（`orderedQty`、`deliveredQty`、`effectiveQualifiedQty`、`undeliveredQty`、`openDefectQty`、`shortageQty`、`refundClosedQty`、`acceptedShortageQty`、`reprintClosedQty`、`returnedQty`、`currentOnHandQty`、`readyForFinalPaymentCheck`、`needsAttention`）。
- **GET /api/projects/:id/physical/deliveries/:deliveryId/receipts**（成员）
  → 200 `{ receipts, progress }`，按时间倒序返回该批次所有验收与冲销记录（含不合格项 `defectItems[]` 与现场破损照片元数据）。
- **POST /api/projects/:id/physical/deliveries/:deliveryId/receipts**（materials:manage）
  请求 `{ clientOpId?, deliveredQty, qualifiedQty, damagedQty?, otherDefectQty?, returnedQty?, defectReason?, defectItems?, photoFileIds?, receivedAt?, note? }`。强制校验 `deliveredQty === qualifiedQty + damagedQty + otherDefectQty` 与 `returnedQty <= damagedQty + otherDefectQty`。基于 `(projectId, clientOpId)` 唯一索引 + `PhysicalItem.appliedReceiptIds` 条件原子更新 + 按 `receiptId` 幂等补齐 `PhysicalItemLog` 实现 FerretDB 无多文档事务下的幂等入库与断线补偿自愈。→ 201（新建或恢复）/ 200（幂等命中） `{ deduplicated, recovered, receipt, progress }`
- **POST /api/projects/:id/physical/receipts/batch**（materials:manage）
  同车多批到货拆分验收：`{ clientOpId?, entries: [{ deliveryId, deliveredQty, qualifiedQty, ... }] }` → 201 `{ results }`。
- **POST /api/projects/:id/physical/deliveries/:deliveryId/receipts/:receiptId/reverse**（materials:manage）
  验收冲销纠错（不原地删改库存）：`{ reason, clientOpId? }` → 201 `{ deduplicated, receipt, progress }`，追加反向验收记录与反向库存变动日志。
- **POST /api/projects/:id/physical/deliveries/:deliveryId/defects/:defectId/resolve**（materials:manage）
  不合格结案：`{ resolution: 'reprint' | 'refund' | 'accept_shortage', createReprintDelivery?, reprintDeliveryId?, returnedQty?, promisedAt?, note? }` → 200 `{ receipt, reprintDeliveryId, progress }`。退款或接受差异绝不增加库存、绝不自动生成财务尾款或退款账目。


## 平台账号（第二阶段）

挂载于 `/api/projects/:id/accounts`，需登录且为项目成员。查看类操作要求成员身份且通过可见范围（visibility）校验；增删改需 `accounts:manage` 权限。

### 数据模型

- `platform`：平台名称（如 QQ/小红书/微博/其他）
- `account`：账号或联系方式
- `mode`：`full`（账号+密码）/ `otp`（仅账号+添加人，便于索取二步验证码）/ `contact`（联系人，无密码）
- `passwordCipher`：仅 full 模式存在。`cipherKeySource: 'user'`（默认）为浏览器端加密密文，格式 `ANONv1:<salt_b64>:<iv_b64>:<data_b64>`（PBKDF2-SHA256 100000 次 + AES-GCM，口令仅存于用户浏览器）；`cipherKeySource: 'server'` 为服务端 AES-256-GCM 密文（密钥 = SHA-256(`PLATFORM_CRYPTO_KEY`，缺省回退 `JWT_SECRET`)）
- `visibility`：`{ userIds: [], roleNames: [] }`，空 = 不限制；非空时仅列出的用户/角色可见，优先于权限点；超管不受限

### GET /api/projects/:id/accounts

成员。查询参数：`platform`（可选筛选）。返回当前用户可见的账号列表（不含密文/明文）。
响应 200：`{ accounts: [{ id, platform, account, mode, cipherKeySource: "user"|"server"|null, hasPassword, note, addedBy: { userId, name, contacts }, visibility, createdAt }] }`

### POST /api/projects/:id/accounts（accounts:manage）

请求：`{ platform, account, mode, note?, visibility? }`。

- mode 为 `full` 时二选一：
  - 浏览器加密（默认）：`{ passwordCipher: "ANONv1:..." }`（前端用保险库口令加密后的密文，服务端原样存储）
  - 服务端加密：`{ cipherKeySource: "server", password: "明文" }`（服务端加密后存储）
- `otp`/`contact` 模式不传密码字段。

响应 201：`{ account }`

### PATCH /api/projects/:id/accounts/:accountId（accounts:manage，且在可见范围内）

可更新 `platform`、`account`、`mode`、`note`、`visibility`；改密码传 `password`（server）或 `passwordCipher`（user，仅 full 模式）；mode 改为非 full 时清除密码。
响应 200：`{ account }`

### DELETE /api/projects/:id/accounts/:accountId（accounts:manage，且在可见范围内）

响应 200：`{ ok: true }`

### POST /api/projects/:id/accounts/:accountId/reveal（成员，且在可见范围内）

仅 full 模式：

- server 模式：响应 200 `{ password: "明文" }`
- user 模式：响应 200 `{ cipher: "ANONv1:..." }`，前端提示输入保险库口令后用 WebCrypto 本地解密

非 full 模式或无密码返回 400 `bad_request`。

---

## 现场任务单

任务模块（现场分工）挂载在 `/api/projects/:id/work-modules`，任务单挂载在 `/api/projects/:id/work-sheet`。均需项目成员身份；模块增删改、代他人确认、查看他人任务单需 `work:manage`（`project:manage` 等价放行，超管不受限）。

### 数据类型

```ts
interface WorkAssignee {
  userId: string; name: string;
  confirmedAt: string|null; confirmedBy: string|null;
  checkedInAt: string|null; completedAt: string|null;   // 签到 / 完成时间
}
interface WorkExternalAssignee {
  externalMemberId: string; name: string; archivedAt: string|null;
  confirmedAt: string|null; confirmedBy: string|null;
  checkedInAt: string|null; completedAt: string|null;
}
interface WorkModuleItem {
  id: string; name: string; description: string; location: string;
  startAt: string|null; endAt: string|null; requiredCount: number;
  assignees: WorkAssignee[]; externalAssignees: WorkExternalAssignee[];
  createdBy: string; createdAt: string;
}
interface WorkSheetData {
  project: { id: string; name: string };
  user: { id: string; name: string; externalMemberId?: string };
  generatedAt: string;
  items: WorkModuleItem[];   // 分配给该成员/档案的模块
}
```

### GET /api/projects/:id/work-modules

成员。响应 200：`{ modules: WorkModuleItem[] }`（按创建时间升序）

### POST /api/projects/:id/work-modules（work:manage）

请求：`{ name: string（≤100 字）, description?: string, location?: string, startAt?: string, endAt?: string, requiredCount?: number（≥1 整数，默认 1）, assigneeIds?: string[], externalAssigneeIds?: string[] }`
校验：`name` 必填；`startAt`/`endAt` 须为合法时间且 startAt 不晚于 endAt；`assigneeIds` 必须全部为项目成员，`externalAssigneeIds` 必须全部为本项目未归档的未注册成员档案。
响应 201：`{ module: WorkModuleItem }`
错误：400 `bad_request`；403 `forbidden`

### PATCH /api/projects/:id/work-modules/:mid（work:manage）

请求字段同 POST（均可选）。`startAt`/`endAt` 需成对提交：任一键出现时两值同时重建，单传其一将把另一清空。替换 `assigneeIds` / `externalAssigneeIds` 时两组独立更新，留任人员保留确认/签到/完成记录，被移除者清除。
响应 200：`{ module: WorkModuleItem }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`（含跨项目 mid）

### DELETE /api/projects/:id/work-modules/:mid（work:manage）

响应 200：`{ ok: true }`
错误：403 `forbidden`；404 `not_found`

### POST /api/projects/:id/work-modules/:mid/confirm

确认成员或未注册成员档案与模块的分配关系。请求 `{ userId?: string, externalMemberId?: string }`（`userId` 与 `externalMemberId` 互斥）：均不传 = 确认本人（项目成员即可）；传任一 = 代他人/未注册成员确认（需 `work:manage` 或 `project:manage`）。记录确认时间与确认人；重复确认幂等，不刷新时间戳。
响应 200：`{ module: WorkModuleItem }`
错误：400 `bad_request`（目标未被分配到该模块）；403 `forbidden`（无权代他人确认）；404 `not_found`

### POST /api/projects/:id/work-modules/:mid/unconfirm

取消确认（清除 confirmedAt/confirmedBy）。请求体与权限同 confirm。
响应 200：`{ module: WorkModuleItem }`

### POST /api/projects/:id/work-modules/:mid/checkin

签到（记录 `checkedInAt`）。请求体与权限同 confirm（不传 `userId` = 本人签到，项目成员即可）；重复签到幂等，不刷新时间戳。
响应 200：`{ module: WorkModuleItem }`
错误：400 目标未被分配到该模块；403 无权代他人签到；404 模块不存在

### POST /api/projects/:id/work-modules/:mid/finish

标记完成（记录 `completedAt`；未签到的成员同时补签到）。请求体与权限同 confirm；重复完成幂等，不刷新时间戳。
响应 200：`{ module: WorkModuleItem }`
错误：同 checkin

### GET /api/projects/:id/work-sheet

本人的现场任务单（项目成员）。响应 200：`WorkSheetData`（items 按 startAt、createdAt 升序；无分配时为空数组）

### GET /api/projects/:id/work-sheet/:userId（work:manage）

查看指定成员的任务单。响应 200：`WorkSheetData`
错误：403 `forbidden`；404 `not_found`（该用户不是项目成员）

前端说明：活动工作区「现场」Tab（`WorkTab.tsx`）：现场岗位列表/新建/编辑/删除、成员确认与代确认、打印排班单入口。打印版式页 `/p/:id/work-sheet/print?user=me|<userId>|all`（`WorkSheetPrint.tsx`）：A4 排班表格（现场岗位/时间/地点/工作内容/确认状态）+ 签字日期栏，`user=all` 时每人一页分页连排，浏览器打印或另存为 PDF。

### GET /api/projects/:id/onsite（成员）

现场模式聚合接口。响应 200：`{ now, myModules, emergency, contacts, incidents, rundowns, publishedRundowns, myPermissions }`——`myModules` 为指派给本人的模块（含 `myAssignee: { confirmedAt, checkedInAt, completedAt }`，state: current/upcoming/done）；`emergency` 为可见的紧急/重要公告（≤5 条）；`contacts` 为填写了联系方式的成员；`incidents` 按权限可见（work:manage 见全部，普通成员仅自己上报的）；`rundowns` 为舞台执行聚合（≤5 条：执行中的 Rundown 恒在列，未开始的仅取开始时间 ±24h 窗口内；元素 `{ id, name, status: 'idle'|'running', startAt, itemCount, currentIndex, currentItemId, currentItemName, currentPlannedStart, currentActualStart, shiftMin }`，idle 时 current* 全 null、shiftMin=0）；`publishedRundowns` 为不受 ±24h 时间窗和执行态限制的全量流程单查表入口（≤30 条，含 `latestReleaseVersion`、`myPosts`、`canManage` 与双岗回执摘要 `ackSummary`）；`myPermissions` 为本人权限点数组（前端据此显隐现场页「失物登记」等权限入口）。

### 现场异常（incidents）

```ts
interface OnsiteIncident {
  id: string;
  category: 'equipment'|'staff'|'material'|'venue'|'safety'|'other';
  note: string; moduleId: string|null; moduleName: string|null;
  reporter: { userId: string; name: string };
  status: 'open'|'resolved'; createdAt: string;
}
```

- **POST /api/projects/:id/onsite/incidents**（成员）
  上报异常并通知项目管理者。请求 `{ category: <六类之一>, note: string（必填，≤500 字）, moduleId?: string }`（`moduleId` 须为本项目任务模块）。
  响应 201：`{ incident: OnsiteIncident }`；400 category 非法/备注为空/模块不存在
- **GET /api/projects/:id/onsite/incidents**（成员）
  `work:manage`/`project:manage` 见全部，普通成员仅见自己上报的；按时间倒序，最多 50 条。
  响应 200：`{ incidents: OnsiteIncident[] }`
- **POST /api/projects/:id/onsite/incidents/:iid/resolve**（需 `work:manage`）
  标记已处理（记录处理人与时间；已处理时幂等不刷新）。
  响应 200：`{ incident: OnsiteIncident }`；404 不存在

## 舞台 Rundown（实用工具）

挂载于 `/api/projects/:id/stage-rundowns`，需登录且为项目成员。查看类操作成员即可；Rundown 与节目的增删改、排序、执行控制、大屏分享管理均需 `tools:manage`（`project:manage` 等价放行，超管不受限）。每项目可建多份 Rundown（如 Day1/Day2、主/副舞台）。

**执行模式**：执行状态存于 Rundown 内嵌 `execution` 子文档，计划数据（`startAt`/`durationMin`）执行期不被改写。执行中（`execution.status === 'running'`）锁定编排：节目增/删/改、修改 `startAt`、删除 Rundown 全部 409 `EXECUTION_RUNNING`（`name`/`note` 仍可改）；reorder 例外——仅允许在未执行节目槽位内重排（有实际记录或为当前节目的位置必须原样，否则 409「执行中仅可调整未执行节目的顺序」）。

### 数据类型

```ts
interface StageParticipant { cn: string; contact: string }
interface StageRundownAttachment { id: string; filename: string; mime: string; size: number }
interface StageRundownItem {
  id: string; name: string; durationMin: number;
  participants: StageParticipant[]; attachments: StageRundownAttachment[]; note: string;
}
interface StageActual { itemId: string; startedAt: string; endedAt: string | null }
interface StageExecution {
  status: 'idle' | 'running' | 'finished';
  currentItemId: string | null;      // 当前节目（finished 时为 null）
  startedAt: string | null;          // 首个节目实际上场时刻
  finishedAt: string | null;
  shiftMin: number;                  // 顺延累积（分钟，可负=提前）；未开始节目预计时间 = 计划 + shiftMin
  actuals: StageActual[];            // 每节目至多一条（最近一次执行）
}
interface StageRundown {
  id: string; name: string; startAt: string; note: string;
  items: StageRundownItem[]; execution: StageExecution;
  createdBy: string; createdAt: string; updatedAt: string;
}
interface StageRundownSummary {
  id: string; name: string; startAt: string; note: string;
  itemCount: number; totalDurationMin: number; executionStatus: 'idle' | 'running' | 'finished';
  createdAt: string; updatedAt: string;
}
interface StageScreenShareInfo { enabled: boolean; token: string }
```

节目顺序即 `items` 数组下标（无独立 order 字段）；每个节目的起止时间由前端自 `startAt` 逐项累加 `durationMin` 推算。素材文件复用 File 模型与 `GET /api/files/:id` 下载。

### GET /api/projects/:id/stage-rundowns

成员。响应 200：`{ rundowns: StageRundownSummary[] }`（按 `startAt`、`createdAt` 升序；`totalDurationMin` 为全部节目时长之和）

### POST /api/projects/:id/stage-rundowns（tools:manage）

请求：`{ name: string, startAt: string, note?: string }`
校验：`name` trim 后非空；`startAt` 须为可解析时间。
响应 201：`{ rundown: StageRundown }`（items 为空数组）
错误：400 `bad_request`；403 `forbidden`

### GET /api/projects/:id/stage-rundowns/:rid

成员。响应 200：`{ rundown: StageRundown }`（附件已解析为 StageRundownAttachment；缺失文件 id 跳过）
错误：404 `not_found`（含跨项目 rid）

### PATCH /api/projects/:id/stage-rundowns/:rid（tools:manage）

请求字段同 POST（均可选）；`name` 提供但 trim 后为空、`startAt` 提供但不可解析 → 400。执行中仅 `name`/`note` 可改。
响应 200：`{ rundown: StageRundown }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；409 `EXECUTION_RUNNING`（执行中修改 `startAt`）

### DELETE /api/projects/:id/stage-rundowns/:rid（tools:manage）

级联删除全部节目的素材文件（存储对象 + File 文档）与现场大屏分享文档。
响应 200：`{ ok: true }`
错误：403 `forbidden`；404 `not_found`；409 `EXECUTION_RUNNING`（执行中禁止删除）

### POST /api/projects/:id/stage-rundowns/:rid/items（tools:manage）

multipart/form-data（`files` 最多 10 个，单个 ≤ 20MB）。字段：
- `name`：必填，trim 后非空
- `durationMin`：必填，1–1440 的整数（否则 400「时长必须为 1–1440 分钟的整数」）
- `changeoverMin`：可选，换台间隔（0–120 整数，默认 `0`）
- `cueNote`：可选，控台 / 催场备注（≤300 字）
- `participants`：可选，JSON 字符串数组 `[{ cn, contact }]`；解析失败或非数组 400；仅保留 `cn` trim 非空项，`contact` 缺省 `''`
- `note`：可选

上传文件按顺序落库为 File 文档并记为节目附件。
响应 201：`{ item: StageRundownItem }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；409 `EXECUTION_RUNNING`（执行中禁止编排变更）

### PATCH /api/projects/:id/stage-rundowns/:rid/items/:itemId（tools:manage）

multipart/form-data，字段同 POST（均可选），另支持 `removeAttachmentIds`（JSON 字符串数组）：命中的附件从节目移除并级联删除存储对象与 File 文档；新上传文件追加在附件列表末尾。
响应 200：`{ item: StageRundownItem }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；409 `EXECUTION_RUNNING`

### DELETE /api/projects/:id/stage-rundowns/:rid/items/:itemId（tools:manage）

删除节目并级联清理其附件文件。
响应 200：`{ ok: true }`
错误：403 `forbidden`；404 `not_found`；409 `EXECUTION_RUNNING`

### PATCH /api/projects/:id/stage-rundowns/:rid/items/reorder（tools:manage）

请求：`{ order: string[] }`：必须与现有节目一一对应（长度相等、id 集合完全相同），否则 400「order 必须与现有节目一一对应」。按 order 重排 items 数组。执行中仅可在未执行节目槽位内重排：当前/已演节目所在位置被移动时 409 `EXECUTION_RUNNING`「执行中仅可调整未执行节目的顺序」。
响应 200：`{ rundown: StageRundown }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；409 `EXECUTION_RUNNING`

### GET /api/projects/:id/stage-rundowns/sync-proposals（tools:manage）

可选 query：`rundownId`。返回 `status === 'pending'` 的待接收报名同步选单列表（传 `rundownId` 时返回目标为该流程单或未指定目标的选单）。
响应 200：`{ proposals: StageSyncProposal[] }`

### POST /api/projects/:id/stage-rundowns/sync-proposals/:proposalId/dismiss（tools:manage）

将 `pending` 选单置为 `dismissed`。
响应 200：`{ ok: true }`；404 `not_found`

### GET /api/projects/:id/stage-rundowns/:rid/claim-candidates（tools:manage）

可选 query：`signupId`。为老流程单中无 `origin` 来源锚点的节目按规范化标题 Dice 相似度推荐候选报名条目（仅白名单字段，无联系方式与备注）。
响应 200：`{ rundownId, rundownRev, items }`

### POST /api/projects/:id/stage-rundowns/:rid/claim-links（tools:manage）

请求：`{ expectedRundownRev?: number, links: [{ rundownItemId, signupId, signupItemId }] }`。补写来源锚点 `origin` 并递增 `rev`（防同报名条目重复绑定）。
响应 200：`{ linkedCount, rundown }`；错误：400 `bad_request`；409 `EXECUTION_RUNNING` / `sync_stale` / `duplicate_link`

### 岗位委派与定稿快照发布（A6）

- **PATCH /api/projects/:id/stage-rundowns/:rid/post-assignments**（`tools:manage`，禁 API 密钥）：配置 `{ consoleUserIds: string[], stagehandUserIds: string[] }`（校验活动有效项目成员，递增 `rev`）。
- **GET /api/projects/:id/stage-rundowns/:rid/releases**：返回 `status === 'published'` 的定稿版本列表 `{ latestReleaseVersion, releases }`（倒序，绝不返回 `staging`）。
- **POST /api/projects/:id/stage-rundowns/:rid/releases/preview**（`tools:manage`）：纯只读预检（可选 `{ basedOnReleaseVersion }` 回退预览），返回 `canPublish`、硬阻断 `blockers[]`（空单/退演撤销/缺必交正式件/文件缺失或未试播）、软警告 `warnings[]`（超批次时长/同演员换装不足/待处理同步差异）、结构化差异卡 `changes[]`、`suggestedNotifyPosts` 与 `affectedFollowingCount`。
- **POST /api/projects/:id/stage-rundowns/:rid/releases**（`tools:manage`）：两阶段原子发布（`staging → published`），请求 `{ expectedRundownRev, clientOpId, releaseNote?, warningAck?, notifyPosts?, basedOnReleaseVersion? }`；同 `clientOpId` 幂等返回 `{ deduplicated: true, ... }`，过期返 `409 release_stale`，硬阻断返 `422 release_blocked`，未确认警告返 `422 warning_ack_required`。
- **GET /api/projects/:id/stage-rundowns/:rid/releases/:ver?view=console|stagehand|public_summary**：`ver` 支持版本号或 `latest`。`console` 限控台/管理者，`stagehand` 限催场/控台/管理者（**不含 `fileId` 与下载直链**），`public_summary` 全项目成员可读；全部视图剔除联系方式、内部备注、评语与试演视频，并附带 `ackSummary` 双岗回执汇总。
- **GET /api/projects/:id/stage-rundowns/:rid/releases/:ver/media-pack?compareTo=**：限控台/管理者，按 `sha256` 对比基准版（默认上一版）标记 `download` / `rename_only` / `unchanged`，返回出场序命名 `packFilename` 及 0 字节重命名脚本 `renameScripts.{sh,bat}`。
- **GET /api/projects/:id/stage-rundowns/:rid/releases/:ver/acks**（A7）：查询指定定稿（或 `latest`）的控台/催场双岗回执状态（`confirmed` / `pending` / `carried_over` 沿用上版 / `pending_previous` / `not_affected`）、`pendingPosts`、`myPosts`、`canProxyAck` 与脱敏催确认文案 `reminderText`。
- **POST /api/projects/:id/stage-rundowns/:rid/releases/:ver/acks**（A7，禁 API 密钥）：提交本人或代记岗位变更回执。请求 `{ post: 'console'|'stagehand', clientOpId, mode?: 'self'|'proxy', proxyChannel?: 'qq'|'intercom'|'onsite', actualResponderLabel?, note? }`。同一 `releaseId + post` 幂等计 1 次（首次 201，重放 200 `deduplicated: true` 不覆盖原确认时间）；`mode='proxy'` 限舞台管理者且必填渠道与回复人姓名；若该岗位存在更新的受影响定稿版本，返回 `409 release_superseded` 并附带最新版本号与差异卡，绝不消除新版待确认提醒；全程不触碰 `execution`/`actuals`。

> **文件保护与流程单防误删**：被已发布/已归档定稿引用的 `File` 记录与存储对象在删除附件或报名正式件时自动跳过物理删除；存在已发布定稿的流程单调用 `DELETE /:rid` 返回 `409 has_published_releases`。

### 执行控制（tools:manage）

全部为 POST，统一响应 200：`{ rundown: StageRundown }`；公共错误：403 `forbidden`；404 `not_found`。

- **POST …/:rid/execution/start**：开始执行。请求 `{ itemId?: string }`（缺省从首节目开始；提供但不存在 → 400「节目不存在」；空节目单 → 400「请先添加节目」）。重置执行记录后从目标节目起计：`status=running`、`startedAt=now`、`shiftMin=0`、`actuals=[目标]`。finished 状态调用 = 重新执行（清旧记录）。错误：409 `ALREADY_RUNNING`（已在执行中）
- **POST …/:rid/execution/advance**：当前节目记 `endedAt=now` 并推进到下一节目；已是末节目则 `status=finished`、`finishedAt=now`、`currentItemId=null`。错误：409 `NOT_RUNNING`
- **POST …/:rid/execution/jump**：跳到指定节目（当前节目记 `endedAt`，目标节目旧 actual 移除后重新起计；跳当前项幂等不写库）。请求 `{ itemId: string }`（缺失 400「缺少节目」；不存在 400）。错误：409 `NOT_RUNNING`
- **POST …/:rid/execution/shift**：顺延累加。请求 `{ minutes: number }`：须为 ±240 内整数（否则 400）；累加后 `|shiftMin| > 1440` → 400。「清零顺延」由前端发 `{ minutes: -shiftMin }`。错误：409 `NOT_RUNNING`
- **POST …/:rid/execution/finish**：当前节目未结束的 actual 记 `endedAt=now`，`status=finished`。错误：409 `NOT_RUNNING`
- **POST …/:rid/execution/reset**：任何状态回 idle 初始态（清空 actuals 与 shiftMin）；idle 时幂等。

### 现场大屏分享（tools:manage）

- **GET …/:rid/screen-share**：惰性创建分享文档后返回。响应 200：`{ share: StageScreenShareInfo }`（初始 `enabled=false`）
- **PUT …/:rid/screen-share**：请求 `{ enabled?: boolean, regenerate?: boolean }`；`regenerate=true` 换新 token（旧链接立即失效）。响应 200：`{ share: StageScreenShareInfo }`

### GET /api/public/rundown-screen/:token（免登录）

现场大屏公开端点（限流 300 次/分钟/IP）。分享不存在、未开启或 Rundown 已删除 → 404 `not_found`「链接不存在或已关闭」。
响应 200：

```ts
{
  projectName: string;
  now: string;                       // 服务器当前时刻（ISO）
  rundown: {
    name: string; startAt: string;
    releaseVersion?: number | null;    // 已发布定稿时为定稿版号，草稿兼容模式为 null
    publishedAt?: string | null;
    items: { id: string; name: string; durationMin: number; participants: { cn: string }[] }[];
    execution: StageExecution;
  };
  announcements: { id: string; title: string; content: string; publishedAt: string }[];
}
```

> **定稿优先策略**：一旦流程单存在已发布定稿（`latestReleaseId`），公开大屏**仅读取最新定稿快照的白名单字段**，草稿修改不会误露大屏；从未发布定稿的旧流程单仍兼容展示草稿。

白名单：items **不含** `note`/`attachments`，participants **仅 `cn`**（联系方式不外泄）；`announcements` 仅 `type=emergency` + 未过期 + 全员可见（visibility 双空）的前 5 条（isPinned、publishedAt 倒序）。

---

## 舞台报名审核（实用工具）

挂载于 `/api/projects/:id/stage-signups`，需登录且为项目成员。采用「角色权限 + 批次级对象委派」双轨权限：
- 舞台管理者（`tools:manage` / `project:manage` / 超管）可管理批次、配置委派（`PATCH /:sid/assignments`，禁止 API 密钥访问）并导入流程单；
- 本批次 `managerUserIds`（报名负责人）可编辑/删改本批次节目、补齐编号、执行表格导入，并查看联系方式与评语；
- 本批次 `reviewerUserIds`（评审）可查看评语并投/撤回本人一票，**不可见联系方式**，不可编辑或拍板；
- 本批次 `deciderUserIds`（拍板人）可拍板录用/候补/不通过/重置待审；
- 未获授权的普通成员仍可读取批次列表与详情（HTTP 200），但后端强制将 `participants[].contact`、`primaryContact.contact` 置空、将 `reviews` 返回为空数组。

### 数据类型

```ts
interface StageSignupAssignments {
  managerUserIds: string[];
  reviewerUserIds: string[];
  deciderUserIds: string[];
}
interface StageSignupBatchAccess {
  isStageAdmin: boolean; canManageBatch: boolean; canReview: boolean;
  canDecide: boolean; canSeeContacts: boolean; canSeeReviews: boolean;
}
interface StageSignupPrimaryContact { name: string; contact: string; }
interface StageSignupConstraints {
  unavailableSlots: string[]; minChangeoverMin: number | null;
  propsNote: string; venueNote: string;
}
interface StageSignupReview {
  userId: string; userName: string; decision: 'approve' | 'reject';
  comment: string; updatedAt: string;
}
interface StageSignupItem {
  id: string; code: string; rev: number; name: string; programType: string;
  durationMin: number; participants: StageParticipant[];
  primaryContact: StageSignupPrimaryContact; auditionUrl: string;
  constraints: StageSignupConstraints;
  completeness: 'draft_incomplete' | 'complete' | 'need_fix';
  isWaitlist: boolean; withdrawnAt: string | null; withdrawnReason: string;
  source: 'manual' | 'table_import' | 'public_form' | 'qq';
  note: string; status: 'pending' | 'approved' | 'rejected';
  reviews: StageSignupReview[];
}
interface StageSignup {
  id: string; name: string; startAt: string; endAt: string; note: string;
  rev: number; codePrefix: string; nextItemSeq: number;
  assignments: StageSignupAssignments; myBatchAccess: StageSignupBatchAccess;
  items: StageSignupItem[]; createdBy: string; createdAt: string; updatedAt: string;
}
interface StageSignupSummary {
  id: string; name: string; startAt: string; endAt: string; note: string;
  rev: number; codePrefix: string; itemCount: number; approvedCount: number;
  missingAuditionCount: number; totalDurationMin: number; availableMin: number;
  myBatchAccess: StageSignupBatchAccess; createdAt: string; updatedAt: string;
}
```

`userName` 由后端按投票者解析（已注销用户显示「未知用户」）；`availableMin` = `endAt` − `startAt` 折算分钟。`code` 由批次内单调递增 `nextItemSeq` 原子分配，删除/改名/排序永不回收。

### GET /api/projects/:id/stage-signups

成员。响应 200：`{ signups: StageSignupSummary[] }`（按 `startAt`、`createdAt` 升序，含当前用户在该批次的 `myBatchAccess` 与 `missingAuditionCount`）

### POST /api/projects/:id/stage-signups（舞台管理者）

请求：`{ name: string, startAt: string, endAt: string, note?: string, codePrefix?: string }`（`codePrefix` 默认 `'S'`，1–8 位字母/数字/连字符）
校验：`name` trim 后非空；`startAt`/`endAt` 须为可解析时间；`endAt` 必须晚于 `startAt`。
响应 201：`{ signup: StageSignup }`（items 为空数组）
错误：400 `bad_request`；403 `forbidden`

### GET /api/projects/:id/stage-signups/:sid

成员。响应 200：`{ signup: StageSignup }`（按 `myBatchAccess` 强制裁剪联系方式与评语）
错误：404 `not_found`（含跨项目 sid）

### PATCH /api/projects/:id/stage-signups/:sid（舞台管理者）

请求字段同 POST（均可选）；合并后仍需 `endAt` 晚于 `startAt`。
响应 200：`{ signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`

### DELETE /api/projects/:id/stage-signups/:sid（舞台管理者）

响应 200：`{ ok: true }`
错误：403 `forbidden`；404 `not_found`

### PATCH /api/projects/:id/stage-signups/:sid/assignments（舞台管理者，禁 API 密钥）

请求：`{ managerUserIds?: string[], reviewerUserIds?: string[], deciderUserIds?: string[] }`（ID 均须为当前活动有效成员或超管）。
响应 200：`{ assignments: StageSignupAssignments, signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden` / `api_key_forbidden`；404 `not_found`

### POST /api/projects/:id/stage-signups/:sid/assign-codes（批次管理权）

为本批次历史无 `code` 的节目条目一次性幂等分配稳定编号，已有 `code` 的绝不改写。
响应 200：`{ assignedCount: number, signup: StageSignup }`
错误：403 `forbidden`；404 `not_found`；409 `conflict`

### POST /api/projects/:id/stage-signups/:sid/import-table/preview（批次管理权）

请求：`{ rows: string[][], columnMap: Record<string, ImportColumnKey>, hasHeader?: boolean }`（单次最多 500 行；`ImportColumnKey` 为 `code | name | programType | durationMin | participants | primaryContactName | primaryContact | auditionUrl | unavailableSlots | minChangeoverMin | propsNote | venueNote | note | ignore`）。
分类规则：有可靠编号按 `update`（附 `emptyFields`）；编号不存在、缺节目名/时长或含秒时长（如 `4:30` / `4分30秒`）标 `invalid`（禁止静默取整）；无编号且命中已有同名/同联系方式或表内重名标 `duplicate_suspect`（附 `candidates`）；其余为 `create`。预览 30 分钟过期。
响应 200：`{ previewId, expiresAt, summary: { total, create, update, duplicateSuspect, invalid }, rows }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`

### POST /api/projects/:id/stage-signups/:sid/import-table/apply（批次管理权）

请求：`{ previewId: string, clientOpId: string, selections: { rowNo: number, action: 'create' | 'update' | 'skip', targetItemId?: string, clearEmptyFields?: string[] }[] }`。
幂等防重：`(projectId, signupId, clientOpId)` 唯一索引；同 `clientOpId` 同内容重放返回既有结果，不同内容返回 `409 idempotency_conflict`。更新时空单元格默认保留原值（仅 `clearEmptyFields` 显式列出时清空），**绝不覆盖 `reviews`、`status`、`isWaitlist`、`withdrawnAt`**。
响应 200：`{ createdCount, updatedCount, skippedCount, results, signup: StageSignup }`
错误：400 `bad_request` / `invalid_import_row`；403 `forbidden`；404 `preview_not_found` / `not_found`；409 `preview_expired` / `idempotency_conflict` / `operation_in_progress` / `conflict`

### POST /api/projects/:id/stage-signups/:sid/items（批次管理权）

请求：`{ name: string, durationMin: number, programType?: string, participants?: StageParticipant[], primaryContact?: StageSignupPrimaryContact, auditionUrl?: string, constraints?: StageSignupConstraints, note?: string }`；`name` trim 后非空；`durationMin` 为 1–1440 整数；`auditionUrl` 仅做基础格式校验（禁 `javascript:`/`data:`/`vbscript:`，后端不发请求抓取）；新节目自动分配稳定 `code` 且 `status` 默认 `pending`。
响应 201：`{ signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`

### PATCH /api/projects/:id/stage-signups/:sid/items/:itemId（批次管理权）

请求字段同 POST（均可选），另支持 `completeness` 与 `expectedItemRev?: number`；携带 `expectedItemRev` 且与当前行 `rev` 不符时拒绝覆盖并返最新行快照。
响应 200：`{ signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；409 `item_revision_conflict`（响应含 `currentItem`）

### DELETE /api/projects/:id/stage-signups/:sid/items/:itemId（批次管理权）

响应 200：`{ signup: StageSignup }`（编号不回收）
错误：403 `forbidden`；404 `not_found`

### PATCH /api/projects/:id/stage-signups/:sid/items/:itemId/status（批次拍板权，兼容入口）

请求：`{ status: 'pending' | 'approved' | 'rejected', isWaitlist?: boolean, reason?: string }`（`isWaitlist` 仅在 `status === 'pending'` 时生效），其余状态值 400「无效的状态」。同步写入 `decisionLogs` 审计记录。推荐使用 `POST .../decision` 获得完整无试演片强确认与撤销/退演联动。
响应 200：`{ signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`

### POST /api/projects/:id/stage-signups/:sid/items/:itemId/decision（批次拍板权）

请求：`{ action: 'approve' | 'waitlist' | 'reject' | 'revoke_approve' | 'withdraw' | 'reset_pending', reason?: string, waitlistOrder?: number | null, forceWithoutAudition?: boolean }`。
- `approve`：默认校验存在可用试演视频（否则返 `422 audition_required`），显式传 `forceWithoutAudition: true` 可强制录用并清除 `needsReapproval`。
- `waitlist`：置 `pending` + `isWaitlist: true`，未传 `waitlistOrder` 时自动顺延分配顺位（1–9999）。
- `revoke_approve`：仅对 `approved` 节目有效，退回 `pending` 并吊销 `deliverable_upload` 令牌与关联未完成分片上传。
- `withdraw`：标记退演（`withdrawnAt` / `withdrawnReason`），同时吊销 `item_receipt` 与 `deliverable_upload` 令牌并中止未完成分片上传。
- 每次操作追加 `decisionLogs` 并记录项目动态 `stage_signup:decision`。
响应 200：`{ signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；422 `audition_required`

### POST /api/projects/:id/stage-signups/:sid/items/:itemId/audition/:ver/mark-broken（批次评审或管理权）

请求：`{ reason: string }`（必填，≤200 字）。将指定版本 `StageAuditionMedia` 标为 `broken`（`ver === 1` 且仅存外链时自动补建外链版本记录），节目完整度置 `need_fix`。返回私信催补参数与脱敏群提醒文案。
响应 200：`{ signup: StageSignup, brokenMedia: StageAuditionMedia, reminder: { projectName, batchName, itemCode, itemName, reason, deadlineAt, groupNotice } }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`

### PUT /api/projects/:id/stage-signups/:sid/items/:itemId/review（批次评审或管理权）

请求：`{ decision: 'approve' | 'reject', comment?: string, auditionVersion?: number }`，其余值 400「无效的投票」。投票绑定当前试演视频版本（`currentAuditionVersion`）：若传 `auditionVersion` 与最新版本不符返 `409 audition_version_stale`；仅更新本人未归档的当前版本票，新视频上传或回执修改后旧票保留归档（`archived: true`）。只记录意见，不改变节目状态。
响应 200：`{ signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；409 `audition_version_stale`

### DELETE /api/projects/:id/stage-signups/:sid/items/:itemId/review（批次评审或管理权）

仅撤回本人当前未归档投票（保留历史版本归档票）；没有则幂等返回。
响应 200：`{ signup: StageSignup }`
错误：403 `forbidden`；404 `not_found`

### GET /api/projects/:id/stage-signups/:sid/export（双导出口径 CSV）

Query：`scope=onsite|internal`（默认 `onsite`）。输出带 UTF-8 BOM 的 CSV 附件，并对 `=`、`+`、`-`、`@`、`\t`、`\r` 开头的单元格加前导 `'` 防公式注入。
- `scope=onsite`（公开/现场审核表）：**严格脱敏**，剔除联系方式、试演链接、评审意见与内部备注。
- `scope=internal`（内部联络表）：需**本批次管理权**，导出含联系方式/试演链接/内部备注的完整表格，并记审计动态 `stage_signup:export_internal`。
响应 200：`text/csv; charset=utf-8` 附件
错误：403 `forbidden`；404 `not_found`

### POST /api/projects/:id/stage-signups/:sid/sync/preview（批次管理权或舞台管理者）

请求：`{ rundownId?: string | null, itemIds?: string[] }`。`rundownId` 留空表示新建流程单模式；仅对比白名单字段（`name` / `durationMin` / `participantCns`），绝不传递联系方式与备注；未勾选的已关联行不触发退演/撤销预警。
响应 200：`StageSyncPreviewResponse`（含 `sourceItemRevs`、`rundownRev`、`adds`、`sourceChanges`、`conflicts`、`lifecycleAlerts`、`unchanged`、`ineligibleItems`、`summary`）

### POST /api/projects/:id/stage-signups/:sid/sync/apply（舞台管理者）

请求：`{ clientOpId, sourceItemRevs, rundownId?, rundownRev?, createRundown?, proposalId?, decisions[] }`。
- `clientOpId` 查 `StageSyncReceipt` 幂等回放（重复请求返 `{ deduplicated: true, ... }`）。
- 强制校验 `sourceItemRevs` 与已有流程单 `rundownRev`（乐观锁条件更新兼容 FerretDB v2），过期或并发抢先返 `409 sync_stale`；执行中返 `409 EXECUTION_RUNNING`。
- 严格白名单写回（`contact` 一律为空串、`note` 不复制），`keep_local` 写入 `acceptedLocalOverrides` 防下次误报冲突。
响应 200：`StageSyncApplyResponse`

### POST /api/projects/:id/stage-signups/:sid/sync/proposals（批次管理权）

请求：`{ targetRundownId?: string | null, suggestedRundownName?: string, itemIds: string[], note?: string }`。供无 `tools:manage` 权限的批次负责人提交已录用且未退演节目的待接收选单，编排人在流程单页打开三向差异预览并应用。
响应 201：`{ proposal: StageSyncProposal }`

### POST /api/projects/:id/stage-signups/:sid/import（舞台管理者，兼容旧入口）

请求：`{ rundownId: string }`。仅面向未开启自助报名且目标流程单无任何 `origin` 来源关联的老数据：执行中返 `409 EXECUTION_RUNNING`，已启用差异同步返 `409 use_sync_preview`。无 `approved` 节目 → 400「没有已通过的节目可导入」。
响应 200：`{ rundown: StageRundown, warnings: string[] }`（递增 `rev` 并附按 `(name, durationMin)` 判定的疑似重复提示）
错误：400 `bad_request`；403 `forbidden`；404 `not_found`；409 `EXECUTION_RUNNING` / `use_sync_preview`

### PUT /api/projects/:id/stage-signups/:sid/form-config（批次管理权，禁 API 密钥）

配置手机自助报名表并管理公开链接。请求字段：`enabled`、`submitDeadlineAt`、`auditionMode`（`upload` | `external_link` | `both`）、`allowedProgramTypes`、`fieldVisibility`（`showUnavailableSlots`/`showMinChangeover`/`showPropsNote`/`showVenueNote`/`showNote`）、`privacyNotice`、`retentionDays`、`maxBatchStorageMb`、`rotateToken?: boolean`。
开启且无活跃链接（或 `rotateToken: true`）时签发 192-bit 随机令牌并**仅返回一次**明文 `formToken`；关闭或重置时立即吊销旧令牌并终止关联未完成分片上传。
响应 200：`{ formToken: string | null, signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden` / `api_key_forbidden`；404 `not_found`

### POST /api/projects/:id/stage-signups/:sid/items/:itemId/receipt/reissue（批次管理权，禁 API 密钥）

重发单条节目私人回执链接并吊销旧回执（关联未完成上传同步终止）。可选传 `{ reopenUntil?: string | null }` 单独限时重开该条目的修改窗口。
响应 200：`{ receiptToken: string, reopenUntil: string | null, signup: StageSignup }`
错误：400 `bad_request`；403 `forbidden` / `api_key_forbidden`；404 `not_found`

### GET /api/projects/:id/stage-signups/:sid/items/:itemId/auditions（舞台管理者 / 批次委派成员）

返回指定节目的全部试演媒体版本记录（`StageAuditionMedia[]`，按 `version` 倒序，含文件元数据与 `sha256`）。
响应 200：`{ auditions: StageAuditionMedia[] }`；未授权普通项目成员返回 403 `forbidden`。

> **试演视频隔离鉴权与流播放**：经 `GET /api/files/:id` 访问 `purpose: 'stage_audition'` 的文件时，仅超管、舞台管理者（`project:manage`/`tools:manage`）或对应批次 `managerUserIds`/`reviewerUserIds`/`deciderUserIds` 允许访问，普通成员猜 ID 返回 `403`；附加 `?inline=1` 时透传 `Range` 请求头，支持本地与 S3/MinIO 返回 `206 Partial Content` 分段播放。

### 正式交付件管理（A5）

节目拍板录用时按节目类型幂等生成默认交付清单（候补不生成）；退演或撤销录用自动关闭未锁定项并吊销活跃补交链。流程单详情（`GET /api/projects/:id/stage-rundowns/:rid`）在每个已关联 `origin` 的条目上透传已采纳版 `adoptedDeliverables[]`（不含试演媒体）。

- `GET /api/projects/:id/stage-signups/:sid/deliverables/reminders`（批次管理权 / 控台 / 舞台管理者）— 返回按主要对接人合并的缺必交件/试播失败需重交催补文案 `reminders[]` 及单独的待试播队列 `pendingCheck[]`。
- `PATCH /api/projects/:id/stage-signups/:sid/items/:itemId/production-spec`（批次管理权 / 控台；`authorizedQqOpenIds` 仅管理权）— 更新演出技术规格（`cueStart`/`fadeOut`/`micCount`/`entryDirection`/`changeoverNote`）与授权 QQ 私聊交件人 OpenID 列表。
- `GET /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables`（舞台管理者 / 批次管理权 / 控台）— 返回交付清单、操作权限 `access`、`productionSpec` 及（仅管理权可见的）`authorizedQqOpenIds`。
- `POST /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables`（批次管理权 / 舞台管理者）— 为已录用且未退演节目新增交付项（`kind`/`title`/`required`/`specNote`/`dueAt`/`assigneeUserId`）。
- `PATCH /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables/:did`（批次管理权 / 舞台管理者）— 修改交付项元信息。
- `POST /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables/:did/versions`（批次管理权 / 控台，multipart `file`）— 上传候选版本（上限 `STAGE_DELIVERABLE_MAX_MB`，默认 `500` MB，音视频/PDF/位图/TXT 白名单）；`sha256` 重复返回 `409 duplicate_file`（传 `allowDuplicate=true` 可覆盖）；已有采纳版时绝不自动顶替。
- `POST /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables/:did/check`（控台 / 舞台管理者）— 记录试播结论 `{ version, checkStatus: 'passed' | 'failed', checkNote?, durationSec? }`（`failed` 必填原因）。
- `POST /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables/:did/adopt`（舞台管理者）— 采纳已试播通过的版本 `{ version }`（未试播返回 `422 check_required`），或 `{ waive: true, reason }` 标记免交并吊销活跃补交链，或 `{ unwaive: true }` 取消免交。
- `POST /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables/:did/token`（批次管理权 / 舞台管理者，禁 API 密钥）— 签发或重发专属补交链接令牌（`maxUploads` 1–50、`expiresInDays` 1–60，明文仅本次返回，重发吊销旧链）。
- `DELETE /api/projects/:id/stage-signups/:sid/items/:itemId/deliverables/:did/token`（批次管理权 / 舞台管理者，禁 API 密钥）— 吊销活跃补交链接并中止分片上传。

> **正式交付件隔离鉴权**：经 `GET /api/files/:id` 访问 `purpose: 'stage_deliverable'` 的文件时，仅超管、舞台管理者（`project:manage`/`tools:manage`）、对应批次 `managerUserIds` 或项目流程单 `postAssignments.consoleUserIds` 允许下载/流播放（支持 `?inline=1` + `Range` 206）；普通成员与纯评审返回 `403`。

### 公开手机自助报名与私人回执（免登录，独立限流）

挂载于 `/api/public`，不携带登录态 Bearer；独立限流（读取 120 次/5 分钟/IP，提交/修改 20 次/15 分钟/IP，分片上传 180 次/5 分钟/IP）。

- `GET /api/public/stage-forms/:token` — 返回表单元信息、截止时间、隐私说明及格式/大小限制（不含任何已提交记录）；链接关闭或作废返 `410`。
- `POST /api/public/stage-forms/:token` — 提交报名（支持 `clientSubmissionId` 并发幂等占位防连点重复建档，撞重返 `200 { deduplicated: true, code, item, receiptToken: null }`）；首次成功返 `201 { code, item, receiptToken }`（回执明文仅此一次返回）。
- `POST /api/public/stage-uploads`、`GET /api/public/stage-uploads/:uploadId`、`PUT /api/public/stage-uploads/:uploadId`、`DELETE /api/public/stage-uploads/:uploadId` — 经 `X-Stage-Token` 请求头鉴权（支持 `batch_form` / `item_receipt` / `deliverable_upload`）。试演片上限由 `STAGE_AUDITION_MAX_MB` 控制（默认 `200` MB），正式件上限由 `STAGE_DELIVERABLE_MAX_MB` 控制（默认 `500` MB），按 `8 MB` 分片顺序上传；`GET` 返回 `received` 偏移供断网续传；偏移不匹配返 `409` 及 `received`；严格 MIME/扩展名白名单与批次容量/并发上限校验；令牌中途作废、达次数上限或退演立即终止并返回 `410`。
- `GET /api/public/stage-deliverables/:token` — 专属补交链元信息（单交付项白名单，含最新试播失败反馈、剩余次数与格式限制；绝不暴露已采纳文件下载 URL；吊销/耗尽/退演返 `410`）。
- `POST /api/public/stage-deliverables/:token` — 消费 `uploadId` 提交候选版本（可选同步更新 `productionSpec`），原子递增 `usedUploads`；`sha256` 重复返 `409 duplicate_file`（`allowDuplicate=true` 可覆盖）；不会自动替换已采纳版。
- `GET /api/public/stage-submissions/:receiptToken` — 仅返回绑定单条目的白名单字段、可编辑状态与试演媒体版本（**不含** `reviews`/`isWaitlist` 或其他条目）；旧回执返 `410 token_revoked`。
- `PATCH /api/public/stage-submissions/:receiptToken` — 在截止时间或单条 `reopenUntil` 窗口内修改白名单字段及更换试演视频（旧媒体置 `superseded`）；传他人 `itemId` 返 `403 forbidden`；超期返 `403 edit_closed`。
- `GET /api/public/stage-submissions/:receiptToken/media/:mediaId` — 校验回执与媒体同属该节目，支持 HTTP `Range`（`206 Partial Content`）流式播放。

---

## 失物招领（实用工具）

项目域挂载于 `/api/projects/:id/lostfound`，需登录且为项目成员。查看类操作成员即可；登记、编辑、删除、认领状态流转与公开分享管理均需 `lostfound:manage`（`project:manage` 等价放行，超管不受限；该权限点默认授予所有角色，见权限点节）。公开域挂载于 `/api/public/lostfound`，**免登录**，按分享 token 只读暴露，限流 300 次/分钟/IP。

### 数据类型

```ts
interface LostFoundItem {
  id: string
  name: string
  note: string                    // 特征描述
  foundAt: string                 // ISO，捡到时间
  foundLocation: string
  status: 'pending' | 'claimed'   // 待认领 | 已认领
  claimedAt: string | null
  claimNote: string               // 认领备注/联系方式，仅项目内可见
  hasPhoto: boolean
  createdAt: string
  updatedAt: string
}

interface LostFoundShareInfo { enabled: boolean; token: string }
```

### GET /api/projects/:id/lostfound

查询参数：`q`（大小写不敏感匹配 name/note/foundLocation）、`status`（仅 `pending|claimed` 生效，非法值忽略）。按 foundAt 倒序，上限 200 条。
响应 200：`{ items: LostFoundItem[] }`

### POST /api/projects/:id/lostfound（lostfound:manage）

multipart/form-data。字段：`name`（必填，trim 后非空，否则 400「名称不能为空」）、`note`、`foundAt`（可选，非法 400「无效的时间」，缺省为当前时间）、`foundLocation`；文件 `photo`（可选，单张，仅图片否则 400「仅支持图片文件」，≤20MB）。照片自动生成 WebP 预览（≤800px、≤100KB）供列表与公开页展示。
响应 201：`{ item: LostFoundItem }`

### GET /api/projects/:id/lostfound/:itemId

响应 200：`{ item: LostFoundItem }`
错误：404 `not_found`（跨项目同理）

### PATCH /api/projects/:id/lostfound/:itemId（lostfound:manage）

multipart/form-data，字段同 POST（均可选）；另支持 `removePhoto=1`（移除照片并级联删除存储对象与 File 文档）。换新照片时先持久化新照片再删旧照片。
响应 200：`{ item: LostFoundItem }`

### DELETE /api/projects/:id/lostfound/:itemId（lostfound:manage）

级联删除照片原图/预览图存储对象与 File 文档。
响应 200：`{ ok: true }`

### PATCH /api/projects/:id/lostfound/:itemId/status（lostfound:manage）

请求：`{ status: 'pending' | 'claimed', claimNote?: string }`，其余值 400「无效的状态」。`claimed` → 记录 `claimedAt` 并保存 `claimNote`（未提供则保留原值）；`pending` → 清空 `claimedAt` 与 `claimNote`。
响应 200：`{ item: LostFoundItem }`

### GET /api/projects/:id/lostfound/:itemId/photo

成员可读。返回照片二进制（有 WebP 预览时优先预览，否则原图）；无照片 404。

### GET /api/projects/:id/lostfound/share（lostfound:manage）

惰性创建分享文档（默认 `enabled: false` + 随机 token，重复 GET token 不变）。
响应 200：`{ share: LostFoundShareInfo }`

### PUT /api/projects/:id/lostfound/share（lostfound:manage）

请求：`{ enabled?: boolean, regenerate?: boolean }`。`regenerate: true` 换新 token，旧链接立即失效。
响应 200：`{ share: LostFoundShareInfo }`

公开页地址：`{站点源}/lf/<token>`（前端免登录路由）。

### GET /api/public/lostfound/:token（免登录）

分享不存在或未开启 → 404 `not_found`「链接不存在或已关闭」。查询参数同项目域列表（`q`/`status`）。
响应 200：`{ projectName: string, items: PublicLostFoundItem[] }`；`PublicLostFoundItem` 为白名单字段 `{ id, name, note, foundAt, foundLocation, status, claimedAt, hasPhoto }`——**不含** `claimNote`/`createdBy` 等内部字段。

### GET /api/public/lostfound/:token/items/:itemId/photo（免登录）

返回照片二进制；item 必须属于该分享的项目（跨项目 404）。

## 自定义工具（实用工具）

项目自定义工具：登记自研组件地址，成员以页内 iframe（embed）或新标签页（link）打开。

### 数据类型

```ts
interface CustomTool {
  id: string; name: string; url: string; description: string;
  mode: 'embed' | 'link';        // embed=页内 iframe；link=新标签页
  passToken: boolean;            // 打开时经 postMessage 握手投递 5 分钟启动令牌（不进 URL）
  scopes: string[];              // 允许插件使用的权限点（仅 ALL_PERMISSIONS 内项，非法项静默丢弃）
  createdBy: { userId: string; name: string };
  createdAt: string;
}
```

### GET /api/projects/:id/custom-tools（成员）

响应 200：`{ tools: CustomTool[] }`（按 createdAt 升序；创建者已注销显示「未知用户」）。

### POST /api/projects/:id/custom-tools（tools:manage）

请求：`{ name, url, description?, mode?, passToken?, scopes? }`。name 必填 ≤50；url 必须可解析且协议为 http/https（≤1000，否则 400 `invalid_url`）；mode 缺省 `embed`；description ≤200；scopes 超集静默过滤。
响应 201：`{ tool: CustomTool }`。

### PATCH /api/projects/:id/custom-tools/:toolId（tools:manage）

部分更新，校验同上。工具不存在 → 404。响应 200：`{ tool: CustomTool }`。

### DELETE /api/projects/:id/custom-tools/:toolId（tools:manage）

删除工具并**级联作废该工具签发的全部 API 密钥**。响应 200：`{ ok: true }`。

### POST /api/projects/:id/custom-tools/:toolId/launch（成员）

passToken=false → 400「该工具未开启身份携带」。否则响应 200：`{ launchToken: string }`——5 分钟有效 JWT（kind=tool-launch），前端优先经 postMessage 握手把令牌投递给组件（embed 走 `window.parent`、link 走 `window.opener`，令牌不进 URL）；移动端 standalone PWA 等无 `window.opener` 场景自动改用一次性 URL fragment `#anon_launch=` 投递（组件侧即读即抹）。

## OpenAPI（API 密钥）

插件/自动化脚本的密钥链路：`anonk_` 前缀 Bearer 凭证，sha256 哈希落库、原文仅创建时返回一次。两个来源：工具兑换（恒 30 天、同 user+tool 顶替）与自助生成（30 天或永久、自由多把）。

### POST /api/open/exchange（公开，限流 60 次/15 分钟/IP）

请求：`{ launchToken: string }`。launchToken 无效/过期 → 401 `invalid_launch_token`（kind 隔离：用户 JWT 同样拒绝）；工具已删 → 404；非项目成员 → 403。
生效 `scopes = 工具 scopes ∩ 用户当前角色权限`；同 (user, tool) 重复兑换**顶替**旧密钥（旧密钥立即失效）。
响应 201：

```json
{
  "apiKey": "anonk_<64hex>",
  "expiresAt": "2026-09-16T00:00:00.000Z",
  "scopes": ["todo:create"],
  "projectId": "<pid>",
  "user": { "id": "<uid>", "name": "…" }
}
```

### GET /api/open/me（需 API 密钥）

以用户 JWT 调用 → 403 `api_key_required`。响应 200：

```json
{
  "user": { "id": "<uid>", "name": "…" },
  "project": { "id": "<pid>", "name": "…" },
  "permissions": ["todo:create"],
  "expiresAt": "2026-09-16T00:00:00.000Z"
}
```

`permissions` 为密钥 scopes 与持有者实时角色权限的交集；永久密钥 `expiresAt` 为 `null`。

### POST /api/open/keys（用户态，API 密钥不可调）

请求：`{ projectId, name, scopes?, permanent? }`。name 必填 ≤50；非项目成员 403；scopes 静默收窄为「合法且用户实际持有」的子集；`permanent: true` 永久有效，否则 30 天。
响应 201：`{ apiKey: string, key: ApiKeyInfo }`——**`apiKey` 原文仅此一次返回**。

### GET /api/open/keys（用户态）

响应 200：`{ keys: ApiKeyInfo[] }`（仅本人，createdAt 倒序）。

```ts
interface ApiKeyInfo {
  id: string; name: string;
  projectId: string; projectName: string;        // 项目已删显示「已删除项目」
  toolId: string | null; toolName: string | null; // 工具兑换的有值（工具已删显示「已删除工具」），手动生成为 null
  scopes: string[];
  createdAt: string; lastUsedAt: string | null; expiresAt: string | null; // expiresAt null = 永久
}
```

### DELETE /api/open/keys/:keyId（用户态）

仅可撤销本人密钥（他人 → 404 `not_found`）；硬删除，撤销后该密钥立即 401。响应 200：`{ ok: true }`。

---

## 整理草稿工作台（Q3，全路由 `rejectApiKey`）

挂载于 `/api/projects/:id/intake-batches`，要求登录用户 JWT + 项目成员身份，**全路由拒绝 `anonk_` API 密钥**；单批次接口额外强制校验 `ownerUserId === req.userId` 且归属当前项目（他人、非发起人超管、离项成员均返回 403 `forbidden`）。

- **GET /api/projects/:id/intake-batches**
  列出本人在当前活动的整理草稿批次摘要与 `pendingItemCount`。
- **GET /api/projects/:id/intake-batches/:batchId**
  返回 `{ batch, context }`：`context` 按调用者实时权限与物料可见范围裁剪，包含 `people`、`eligibleProjects`、`openTodos`、`transactions`（仅本人可编辑账目）、`materialTypes`、`resources` 与 `stageDeliverables`。
- **PATCH /api/projects/:id/intake-batches/:batchId/items/:seq**
  编辑待办/账目/待补原件草稿（已确认条目返回 409 `already_confirmed`），递增 `item.confirmVersion` 与 `batch.rev` 使先前 QQ 私聊确认码立即失效。
- **POST /api/projects/:id/intake-batches/:batchId/items/:seq/confirm**
  单行确认落库（实时复核待办/财务权限与 `expectedConfirmVersion`）：待办支持 `mode: 'create'`（新建）或 `mode: 'append_update'`（追加到已有 `targetTodoId` 进度）；账目校验经手人非空并复用 `createFinanceEntry`。
- **POST /api/projects/:id/intake-batches/:batchId/items/:seq/skip**
  跳过单条未确认草稿（绝不级联删除已生效记录）。
- **POST /api/projects/:id/intake-batches/:batchId/items/:seq/attach**（`multipart/form-data`，字段 `file` + `destination`）
  将后发文件送回原记录，支持 4 种去向并严格复核实时权限与可见性（缺权限统一 403，绝不降级存为全员可见普通文件；未传文件绝不建空版本）：
  - `material_append`（`resourceId`、`note?`）：追加已有资料为新版本；
  - `material_create`（`typeId`、`name`、`note?`）：新建资料及 v1；
  - `finance_receipt`（`transactionId`）：挂回已有账目凭证，按 `sha256` 去重（同图重传返回 200 `{ deduplicated: true }`，绝不新增支出或重复挂图）；
  - `stage_deliverable`（`deliverableId`）：追加舞台节目正式件候选版（不覆盖已采纳正式版）。
- **POST /api/projects/:id/intake-batches/:batchId/switch-project**
  请求 `{ targetProjectId }`；已有已确认条目返回 409 `has_confirmed_items`。切换瞬间清空所有已选人员、已关联旧待办/资料与文件目标并递增全部条目 `confirmVersion`。
- **POST /api/projects/:id/intake-batches/:batchId/cancel**
  取消本批剩余待处理草稿，保留已生效正式待办与账目。
