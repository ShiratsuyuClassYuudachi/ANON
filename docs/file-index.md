# 文件功能索引（供 Agent 定位代码用）

> 修改代码前先用本文档定位相关文件，**禁止全库遍历找代码**。
> 维护规则（强制）：功能开发过程中可先不更新；**用户确认合并时必须同步更新本索引**——合并前更新对应条目（功能描述、功能域速查表、路由挂载表），新增补条目、删除/改名同步移除或修正（与 docs/features.md 等文档同批补齐，缺一不得合并）。
> 仅列功能定位所需的要点；接口细节见 `docs/api.md`，功能行为见 `docs/features.md`。

## 架构速览

- 请求链：浏览器 → Cloudflare Worker（`worker/src/index.js`，`/api/*` 反代源站、静态走 ASSETS）→ 源站 nginx（`frontend/nginx.conf`，`/api/` → backend:4000）→ Express（`backend/src/app.ts`）→ FerretDB(MongoDB 协议) / S3(MinIO)。
- 前端：React 18 + Vite 6 PWA，入口 `frontend/src/main.tsx` → `App.tsx` 路由表；全部请求经 `api/client.ts`（Bearer、会话隔离、跨标签页刷新与上传重试）；共享类型集中在 `types.ts`。
- 后端：Express + Mongoose；路由统一挂 `/api/projects/:id/*`（项目域）与 `/api/{auth,admin,me,open,push,invites,files,cron}` + `/api/public/lostfound`（顶级域，后者免登录）；权限经 `middleware/projectAccess.ts` 的 `loadMembership` + `requirePermission`；API 密钥（`anonk_` 前缀 Bearer）经 `middleware/auth.ts` 分流鉴权，项目域内由 loadMembership 按 key 绑项目 + scopes 收窄。
- 纯前端演示站：`frontend/src/demo/` 构建期拦截 `fetch('/api/*')`，内存库 mock 全部后端契约。

## 功能域速查表（改哪个功能 → 看哪些文件）

| 功能域 | 后端 | 前端 | 测试 |
|---|---|---|---|
| 认证/注册/会话 | routes/auth.ts、middleware/auth.ts、services/session.ts、utils/jwt.ts、models/{User,RefreshToken,InviteCode}.ts | pages/{Login,Register}.tsx、auth.tsx、api/client.ts | tests/auth.test.ts |
| 项目/成员/角色/邀请 | routes/{projects,invites,personalInvites,externalMembers}.ts、models/{Project,Membership,ProjectInvite,ExternalMember,ExternalMemberBatchReceipt}.ts、services/{permissions,projectPeople,personBinding,roleDelegation}.ts | pages/{Projects,ProjectHome,InviteAccept,PersonalInvite}.tsx、project/{MembersTab,TaskAssigneePicker,RolesTab,SettingsTab}.tsx | tests/{projects,invites,external-members,personal-invites}.test.ts |
| 待办（含模板/进度） | routes/todos.ts、models/{Todo,ReminderLog}.ts、services/{template,todos}.ts | project/{TodosTab,TodoFormDialog,TodoActionSheet}.tsx | tests/{todos,todo-complete,todo-updates,template}.test.ts |
| 财务 | routes/finance.ts、models/{Transaction,TransactionAudit,FinanceRuleSet,FinanceSnapshot,FinanceTransfer}.ts、services/{finance,financeEntries,financeAudits,financeSnapshots,financeStatement,financeTransfers,financeRules,financeRuleLogic,financeKernel,financeCsv}.ts | project/FinanceTab.tsx、project/finance/（规则、结算、分摊、原账补凭证、更正对照/记录、结算快照、个人对账单、实付转款追踪与导出）、demo/handlers/finance.ts（同契约） | tests/{finance,financeAudit,financeSnapshots,financeTransfers,finance-rules,finance-kernel,finance-demo}.test.ts |
| 物料/资料库/文件 | routes/{materials,files}.ts、models/{Resource,ResourceType,ResourceVersion,MaterialBatch,File}.ts、services/{materialVisibility,materialUploads,materialBatch,preview,storage}.ts、middleware/upload.ts | project/MaterialsTab.tsx（两层类别/规格组筛选/类别管理/上传进度/小图与大图预览）、project/MaterialBatchUploadDialog.tsx（多文件3并发暂存/四态预览表/新旧缩略图并排对照/冲突重试）、components/{AuthImg,AuthMedia}.tsx | tests/{materials,material-uploads,materialBatch,files}.test.ts |
| 实物/物资台账与送印验收 | routes/physical.ts、models/{PhysicalCategory,PhysicalItem,PhysicalItemLog,MaterialDelivery,MaterialReceipt}.ts、services/{materialDeliveries,materialReceipts}.ts | project/PhysicalTab.tsx、project/{DeliveryFormDialog,ReceiptFormDialog,DefectResolveDialog}.tsx | tests/{physical,materialDeliveries,materialReceipts}.test.ts |
| 平台账号（加密） | routes/accounts.ts、models/PlatformAccount.ts、services/platformCrypto.ts | project/AccountsTab.tsx、crypto.ts（浏览器端加密） | tests/accounts.test.ts |
| 公告 | routes/announcements.ts、models/{Announcement,AnnouncementConfirmation}.ts | project/AnnouncementManager.tsx | tests/announcements.test.ts |
| 仪表盘/聚合 | routes/dashboard.ts、services/dashboard.ts、models/DashboardPreference.ts | project/DashboardTab.tsx | tests/dashboard.test.ts |
| 风险预警 | routes/risks.ts、models/RiskInstance.ts、services/risk.ts | DashboardTab.tsx（内嵌展示） | tests/dashboard.test.ts |
| 现场模式/工作模块/任务单 | routes/{onsite,workModules,workSheet}.ts、models/{WorkModule,Incident,StageReleaseAck}.ts、services/{workModules,stageReleaseAcks}.ts | pages/{OnsitePage,WorkSheetPrint}.tsx、project/WorkTab.tsx、project/tools/{StageLookupView,ReleaseAckBanner}.tsx、lib/{offlineQueue,stageOfflineCache}.ts | tests/{onsite,workModules,stageOnsiteLookup}.test.ts |
| 舞台工具（编排/报名/阶段/执行/大屏/正式件/定稿/查表回执） | routes/{stageRundowns,stageSignups,publicStage,stages,files}.ts、models/{StageRundown,StageRundownRelease,StageReleaseAck,StageScreenShare,StageSignup,StageSignupImportPreview,StageSignupImportReceipt,StagePublicToken,StageAuditionMedia,StageSubmissionReceipt,StageSyncReceipt,StageSyncProposal,StageDeliverable}.ts、services/{stageAccess,stageRundowns,stageReleases,stageReleaseAcks,stageSignups,stageSync,stagePublic,stageDeliverables,qqStageDeliverable,chunkUploads}.ts | project/tools/*.{ts,tsx}、components/stage/*.tsx、project/{ToolsTab,StageManager,StageStepper}.tsx、pages/{RundownScreenPage,PublicStageForm,PublicStageReceipt,PublicDeliverableUpload}.tsx、pages/OnsitePage.tsx（定稿查表与舞台执行卡） | tests/{stageRundowns,stageRundownRelease,stageOnsiteLookup,stageExecution,stageSignups,stageSignupGrid,stagePublicSignup,stageReviewDecision,stageRundownSync,stageDeliverables}.test.ts |
| 失物招领/公开查找页 | routes/lostFound.ts、models/{LostFoundItem,LostFoundShare}.ts、services/permissions.ts（迁移） | project/tools/LostFound*.tsx、pages/PublicLostFound.tsx、pages/OnsitePage.tsx（现场录入入口） | tests/lostFound.test.ts |
| 自定义工具/OpenAPI（API 密钥） | routes/{customTools,open}.ts、models/{CustomTool,ApiKey}.ts、middleware/auth.ts（anonk_ 分流 + rejectApiKey 围栏）、middleware/projectAccess.ts（项目绑定 + scopes 收窄）、utils/jwt.ts（kind 隔离 + tool-launch） | project/ToolsTab.tsx、project/tools/{CustomToolEmbed,CustomToolDialog}.tsx、lib/toolLaunch.ts（启动令牌 postMessage 握手投递）、components/ApiKeysCard.tsx（Me 页）、lib/permissions.ts（共享权限清单） | tests/{customTools,open}.test.ts |
| 里程碑 | routes/milestones.ts、models/Milestone.ts | project/MilestoneSection.tsx | — |
| 通知（邮件+WebPush+QQ）/ cron | services/{notifications,mailer,webpush,qqApi,qqbot,qqEvents,qqWebhook}.ts、routes/{push,cron,qqWebhook}.ts、models/{PushSubscription,ReminderLog,WeeklyReportLog,QQBindCode}.ts、routes/{me,projects}.ts（qq-bind-code 与 qq-binding/:groupOpenId 端点） | lib/push.ts、components/{PushBanner,PushSettingsCard,QqBindCard}.tsx、project/SettingsTab.tsx（QQ 群通知卡：多群绑定/逐群类型勾选与舞台授权）、scripts/patch-sw.mjs | tests/{notifications,push,cron,qq,qq-webhook}.test.ts |
| QQ 帮助菜单 | services/{qqHelp,qqEvents,qqContext}.ts（总菜单、六类分项、欢迎消息、帮助保留会话） | help/content.ts（入口指引） | tests/qq-help.test.ts |
| QQ AI 录单（群@ + 单聊） | services/{ai,qqIntake,qqContext,qqTodo,qqFinance,stageSignups,financeEntries,todos}.ts、qqEvents.ts（消息分发与控制回复）、models/{User,Project}.ts（稳定 QQ 身份/群授权）、config.ts（ai 块，AI_API_KEY 未配静默禁用） | —（群/单聊消息入口，群舞台授权见项目设置） | tests/{ai-intake,qq-stage-signup,qq-todo,qq-materials-finance}.test.ts |
| QQ 物料上传 | services/{qqMaterials,qqAttachments,qqContext}.ts、qqEvents.ts、models/{Resource,ResourceType,ResourceVersion,File}.ts | project/MaterialsTab.tsx（读取上传结果） | tests/{qq-materials-finance,qq-attachments}.test.ts |
| QQ 聊天记录导出与主动整理 | services/{qqChatExport,qqCollectSession,qqIntakeBatch,ai,qqEvents,qqContext}.ts、routes/intakeBatches.ts（/api/projects/:id/intake-batches，rejectApiKey）、models/{File,IntakeBatch}.ts（个人文件 + 持久化草稿批次）、routes/files.ts（个人文件权限分支） | pages/{DownloadFile,IntakeWorkbench}.tsx（/dl/:id、/p/:id/intake/:batchId）、pages/ProjectHome.tsx（整理草稿入口）、demo/handlers/intakeBatches.ts | tests/{qqExport,qqExportFailure,qqCollect,qqIntakeBatch,qqIntakeConfirm,intakeBatches,files}.test.ts |
| PWA 安装入口 | —（纯前端） | lib/pwaInstall.ts（事件捕获/状态）、components/PwaInstallGuide.tsx（指引弹层）、pages/ProjectHome.tsx（「更多」Sheet 行） | .walkthrough/pwa-install.mjs（走查） |
| 试用模式 | services/trial.ts、models/TrialSession.ts、services/demoSeed.ts | components/TrialBanner.tsx | tests/trial.test.ts |
| 纯前端演示站 | —（mock 后端契约） | demo/ 全目录、components/{DemoBadge,DemoBanner}.tsx、vite.config.ts | — |
| 新手引导/帮助中心/教程 | routes/me.ts（onboarded 端点） | components/onboarding/*、components/help/content.ts、pages/DocsPage.tsx；文档教程 docs/tutorial.md | tests/onboarding.test.ts |
| 操作日志/动态 | models/Activity.ts、services/activity.ts、routes/activities.ts | —（暂未暴露界面） | — |
| 可见范围（visibility） | services/visibility.ts、models/ResourceType.ts（visibilitySchema 共用子文档） | project/VisibilityPicker.tsx | 散见于各域测试 |
| 个人中心/超管 | routes/{me,admin}.ts | pages/{Me,Admin}.tsx | tests/{me,admin}.test.ts |
| 边缘部署/运维 | worker/src/index.js（含 QQ webhook 边缘验签/即时 ACK）、wrangler.toml、docker-compose.prod.yml、frontend/nginx.conf、前后端 Dockerfile | — | .github/workflows/dependency-scan.yml |

## 后端 `backend/`

### 装配与基建
- `src/app.ts` — Express 装配：helmet + API no-store/Vary: Authorization + json(2mb) + `/api/health` + errorHandler；路由挂载表（见下文「路由挂载」）
- `src/config.ts` — 环境配置聚合：port/mongoUri/jwtSecret/S3/SMTP/VAPID/trialEmail
- `src/index.ts` — 启动入口：连 Mongo → initStorage → grantPermissionToAllRoles（新权限点迁移）→ startTrialSweeper → listen
- `src/middleware/auth.ts` — authRequired 校验 Bearer（`anonk_` 前缀走 ApiKey 哈希鉴权：过期即删、lastUsedAt 1h 节流回写；否则 JWT）；requireSuperAdmin 超管闸；rejectApiKey 用户态专属接口围栏（403 api_key_forbidden）
- `src/middleware/projectAccess.ts` — loadMembership 载入 project/membership/myPermissions（API 密钥请求尾部统一收窄：绑项目错配 403 api_key_wrong_project、myPermissions ∩ key.scopes）；requirePermission(perm)
- `src/middleware/errorHandler.ts` — 统一业务/上传/存储错误与 JSON 400/413 为 `{error:{code,message}}`，解析失败不记录原始请求体
- `src/middleware/upload.ts` — Multer 2.5 磁盘上传（普通文件 20 MB、物料 1 GB、分片 8 MB，均含边界；UUID 命名）；fixFilename 中文名修复
- `src/utils/async.ts` — ah 包装 async handler 转 next(err)
- `src/utils/errors.ts` — AppError(status, code, message)
- `src/utils/jwt.ts` — signToken/verifyToken（15 分钟，kind:'user'）；signToolLaunchToken/verifyToolLaunchToken（5 分钟 kind:'tool-launch'，仅可兑换 API 密钥）
- `vitest.config.ts` — Vitest 4，8 worker 并发共享内存库（`maxWorkers: 8` + `fileParallelism: true`，隔离库与独立上传目录）+ 无数据库 `finance-pure` 子项目，注入测试 `JWT_SECRET`
- `scripts/seed-demo.ts` — CLI 种子：5 用户 + 示例项目 + 邀请码 DEMO-2026
- `scripts/check-openapi-coverage.ts` — OpenAPI 覆盖率校验：检查重复操作并双向比对 app.ts 挂载表与 `docs/openapi.yaml`（`--list` 打印全部操作清单；新增 app.use 时同步脚本内挂载表）

### 路由挂载（app.ts）
- 顶级：`/api/qq`(webhook 回调，全局 json() 前挂载取原始 body)、`/api/auth`(限流 50/15min)、`/api/admin`、`/api/me`、`/api/open`、`/api/push`、`/api/invites`、`/api/files`、`/api/cron`、`/api/projects`、`/api/public/lostfound` 与 `/api/public/rundown-screen`(免登录,限流 300/min)、`/api/public`(publicStageRouter 自助报名/断点续传/私人回执，独立限流)
- 项目域 `/api/projects/:id/`：`files` `todos` `external-members` `work-modules` `work-sheet` `finance` `materials` `physical` `accounts` `dashboard` `onsite` `risks` `announcements` `activities` `stages` `stage-rundowns` `stage-signups` `custom-tools` `lostfound` `milestones`

### 路由 `src/routes/`（32 个，一文件一业务域）
- `qqWebhook.ts` — POST /api/qq/webhook：QQ 事件回调（op13 地址验证签名回包、op0 验签+去重+异步分发 handleQQEvent；须在全局 json() 前挂载取原始 body）
- `auth.ts` — POST register/login/refresh/logout，JWT+refresh 轮换；/login 内嵌试用入口（trialLogin）
- `admin.ts` — 超管邀请码 POST/GET /invite-codes
- `me.ts` — 个人资料 GET/PATCH /（GET 响应含 qq:{enabled,bound}）、POST /onboarded、QQ 绑定 POST /qq-bind-code、DELETE /qq-binding、R1 跨活动待处理工作台 GET /pending-actions（8 适配器并发容错 + 权限零泄露）
- `projects.ts` — 项目 CRUD + roles/members/invites 子资源 + QQ 群绑定 POST /:id/qq-bind-code、DELETE/PATCH /:id/qq-binding/:groupOpenId + R2 下一届结构复制 POST /:id/clone/{preview,apply}（只读预览 + clientOpId 幂等创建）
- `externalMembers.ts` — 未注册成员建档/查询/编辑/归档恢复、手动关联已入项账号；member:manage 管理，项目内成员可读
- `invites.ts` — GET /:token 查询、POST /:token/accept
- `todos.ts` — 待办 CRUD、模板 import/export、POST /:todoId/complete|updates
- `finance.ts` — 账目 CRUD（含 expectedVersion 乐观锁 409 与必填更正原因）、POST /check-similar 48h 相似账检查、POST/DELETE /:txId/attachments 原账补/删凭证、GET /:txId/audits 更正记录、F2 结算快照 /snapshots* 与脱敏个人对账单 /snapshots/:ver/statements/:personKey、F3 实付转款 /transfers*（登记/收讫/争议/冲销与剩余差额）、PATCH /ticket、GET /export（收支或结算 CSV），严格财务权限下的 /rules、/preview 与冲突裁决
- `materials.ts` — 资料类型/资源/版本 CRUD（含 `DELETE /:resourceId/versions/:version` 与删除前 409 送印引用保护、活跃交付摘要）、preview/download、内联预览白名单（位图+PDF/Markdown/音视频）、M1 批量上传预览/提交/重试
- `files.ts` — 双路由：项目内 POST 上传；/api/files GET /:id 下载（含 `stage_audition` / `stage_deliverable` RBAC 隔离与 `?inline=1` Range 206 流播放）
- `physical.ts` — 实物分类/条目 CRUD、POST /items/:itemId/log、GET /summary、M2 送印/交付批次 `/deliveries*` CRUD 与 `/upgrade`、M3 分批到货验收 `/receipts/batch`、`/deliveries/:did/receipts*`、`/deliveries/:did/defects/:defectId/resolve` 与冲销纠错
- `accounts.ts` — 平台账号 CRUD、POST /:accountId/reveal 揭示凭证
- `announcements.ts` — 公告 CRUD、POST /:announcementId/confirm、GET /:announcementId/confirmations 确认名单
- `dashboard.ts` — GET / /preferences /summary /my-actions /schedule、PATCH /preferences
- `risks.ts` — GET /、POST /evaluate、POST /:riskId/ignore|restore
- `onsite.ts` — GET / 现场聚合（含 rundowns 舞台执行：running 恒在列 + ±24h 窗口 idle；及 publishedRundowns 全量定稿查表摘要与双岗回执状态，不受时间窗与执行态限制）、GET/POST /incidents、POST /incidents/:iid/resolve
- `workModules.ts` — 工作模块 CRUD、POST /:mid/confirm|unconfirm|checkin|finish
- `workSheet.ts` — GET / 本人任务单、GET /:userId、GET /external/:memberId（work:manage）
- `stages.ts` — 阶段 CRUD、PATCH /reorder
- `stageRundowns.ts` — 流程单 CRUD（含 `rev`、`changeoverMin`、`cueNote`、`latestReleaseId`/`latestReleaseVersion`、已发布定稿防删 409 `has_published_releases`）、节目 items、reorder（执行中仅未执行节目槽位可重排，动已演/在演位置 409）、岗位委派（`post-assignments`，禁 API 密钥）、定稿快照预检/原子发布/列表/分岗脱敏读取、增量播放包与双岗变更回执（`releases*`、`releases/:ver/acks` 含代记与旧版 409 `release_superseded` 拦截）、待接收同步选单（sync-proposals/dismiss）、老条目认领关联（claim-candidates/claim-links）、execution 执行控制（start/advance/jump/shift/finish/reset）、screen-share 开关、publicRundownScreenRouter 公开大屏（有定稿优先读 `latestRelease` 白名单）
- `stageSignups.ts` — 报名批次/节目、批次级委派（assignments，禁 API 密钥）、稳定编号补齐（assign-codes）、表格粘贴预览与幂等应用（import-table/*）、字段级脱敏、expectedItemRev 乐观锁 409、按版本投票与防过期（review，409 audition_version_stale）、试演片标坏催补（mark-broken）、拍板/候补/撤销/退演审计与吊销（decision + 兼容 status）、双口径脱敏/内部 CSV 导出（export）、PUT form-config、POST receipt/reissue、GET auditions、三向差异同步与待接收选单（sync/{preview,apply,proposals}）、收口旧入口 POST /:sid/import（409 use_sync_preview）、正式交付件管理（deliverables/reminders、production-spec、deliverables CRUD/versions/check/adopt/token）
- `publicStage.ts` — 免登录公开自助报名表（stage-forms）、8 MB 断点续传分片接口（stage-uploads，支持 `batch_form`/`item_receipt`/`deliverable_upload`）、单条目私人回执查看/修改/本人 Range 播放（stage-submissions）、单交付项专属补交链（stage-deliverables），独立限流
- `customTools.ts` — 自定义工具 CRUD（tools:manage；DELETE 级联删该工具 ApiKey）、POST /:toolId/launch（成员可用，passToken 工具签发 5 分钟启动令牌）
- `open.ts` — OpenAPI 模式：POST /exchange（launch token 换 30 天 API 密钥，限流 60/15min，同 user+tool 顶替）、GET /me（apikey 自查身份/权限交集/有效期）、keys CRUD（自助生成 30 天或永久，一次性返回原文；authRequired+rejectApiKey 防密钥造密钥）
- `lostFound.ts` — 双路由：项目域物品 CRUD/status/photo/share（lostfound:manage）；公开域免登录只读（token + 字段白名单）
- `milestones.ts` — 里程碑 CRUD、POST /:milestoneId/complete
- `activities.ts` — GET / 项目动态流（limit≤50）
- `push.ts` — GET /config(VAPID)、POST/DELETE /subscription
- `cron.ts` — CRON_SECRET 鉴权：POST /reminders、POST /weekly-report

### 模型 `src/models/`（58 个，Mongoose，`models.X ?? model(...)` 幂等注册）
- `User.ts` — 用户：email/name/passwordHash/isSuperAdmin/contacts/qqOpenId（QQ 单聊投递目标，publicUser 不导出）/qqUnionOpenId/qqMemberIds（群维度 member_openid 对照表，群@指派解析用）；导出 publicUser() 脱敏
- `RefreshToken.ts` — 会话：tokenHash(sha256 唯一)、expiresAt
- `InviteCode.ts` — 注册邀请码：code/createdBy/usedBy/usedAt
- `Project.ts` — 项目：name/status/stages/roles/ticketTypes/qqGroups[{groupOpenId,types,allowStageSignup}]（QQ 多群投递目标、逐群订阅与舞台授权，授权默认关闭）；导出默认阶段
- `ExternalMember.ts` — 项目内未注册成员档案：姓名/岗位/联系方式/归档/账号关联；不创建 User、不授予登录权限
- `Membership.ts` — 成员：projectId+userId+roleName（唯一索引）
- `ProjectInvite.ts` — 项目邀请：token/roleName/expiresAt
- `Todo.ts` — 待办：title/assigneeIds/dueAt/status/qqSourceGroupOpenId（QQ 群@录单来源群，节点/到期提醒只回该群）
- `ReminderLog.ts` — 提醒去重：todoId+kind+targetId（唯一；targetId 必填写入——FerretDB sparse 索引将缺失字段按 null 索引）
- `QQBindCode.ts` — QQ 绑定码：code 唯一/kind(user|project)/userId|projectId/expiresAt（TTL 自动清理）
- `IntakeBatch.ts` — QQ 转发主动整理草稿批次：ownerUserId+batchNo 唯一索引、projectId 可空（awaiting_project）、sourceDigest 查重、sourceMessages 编号原文与 items 候选草稿数组、14 天有效期
- `Transaction.ts` — 财务：混合付款身份、四种支出分摊、旧 splitAmong 兼容、optimisticConcurrency 版本锁与 attachmentDeferred 待补标记
- `TransactionAudit.ts` — F1 账目更正与凭证变动审计：action（amend/attach/detach）、版本号跃迁、字段变更前后值（已删附件仅留文件名）与原因
- `FinanceRuleSet.ts` — 公款池规则、逐项绑定冲突与项目单文档版本锁
- `FinanceSnapshot.ts` — F2 不可变结算版本快照（按 `{ projectId, version }` 唯一固化账目修订号、规则版本、逐人净额与告警快照）
- `FinanceTransfer.ts` — F3 展后实付转款记录（`clientOpId` 幂等、收讫/代记/争议/冲销状态与 `finance_transfer` 独立凭证）
- `ProjectCloneJob.ts` — R2 跨届结构复制幂等任务（`{ createdBy, clientOpId }` 唯一）
- `Resource.ts` / `ResourceType.ts` / `ResourceVersion.ts` / `File.ts` — 资料库：两层类别（parentId）→资源→版本→文件；ResourceType 导出共用 visibilitySchema
- `PhysicalCategory.ts` / `PhysicalItem.ts` / `PhysicalItemLog.ts` — 实物台账：分类(含默认常量)/条目(状态枚举+中文标签)/操作日志
- `PlatformAccount.ts` — 平台账号：platform/mode/passwordCipher/visibility
- `Announcement.ts` / `AnnouncementConfirmation.ts` — 公告 + 确认记录（唯一索引）
- `DashboardPreference.ts` — 仪表盘偏好：defaultView/cardOrder
- `RiskInstance.ts` — 风险：ruleCode/level/status/fingerprint
- `Incident.ts` — 现场异常：category/note/status；导出 INCIDENT_CATEGORIES
- `WorkModule.ts` — 现场工作模块：requiredCount/assignees(确认/签到)
- `Milestone.ts` — 里程碑：title/date/completedAt
- `StageRundown.ts` / `StageRundownRelease.ts` / `StageReleaseAck.ts` / `StageScreenShare.ts` / `StageSignup.ts` / `StageSignupImportPreview.ts` / `StageSignupImportReceipt.ts` / `StagePublicToken.ts` / `StageAuditionMedia.ts` / `StageSubmissionReceipt.ts` / `StageSyncReceipt.ts` / `StageSyncProposal.ts` / `StageDeliverable.ts` — 舞台流程单（含 `rev`、`postAssignments`、`latestReleaseId`/`latestReleaseVersion`、`changeoverMin`、`cueNote`、`origin` 来源锚点与 execution 子文档）/ 不可变定稿快照（`staging`/`published`/`archived`、差异卡与锁定文件元信息）/ 控台与催场双岗变更回执（`{ releaseId, post }` 唯一索引，支持本人确认与代记）/ 大屏对外分享 / 报名（含稳定编号/rev/批次委派/formConfig/reopenUntil/reviews/productionSpec/authorizedQqOpenIds）/ 表格导入预览与幂等回执 / 公开令牌（仅 sha256）/ 试演媒体版本 / 公开提交并发幂等表 / 三向同步幂等回执与双角色待接收选单 / 正式交付件与候选版本记录
- `LostFoundItem.ts` / `LostFoundShare.ts` — 失物（单照片+预览引用、认领状态）/ 对外分享（token 唯一、开关）
- `Activity.ts` — 操作日志：type/message/sourceId（90 天 TTL）
- `PushSubscription.ts` — WebPush 订阅：endpoint/p256dh/auth（端点唯一）
- `TrialSession.ts` — 试用会话：keyHash/userId/projectId/expiresAt(24h)
- `WeeklyReportLog.ts` — 周报发送记录：projectId+weekStart（唯一）
- `CustomTool.ts` — 自定义工具：projectId/name/url/mode(embed|link)/passToken/scopes
- `ApiKey.ts` — API 密钥：keyHash(sha256 唯一)/userId/projectId/toolId(可选，工具兑换来源)/scopes/expiresAt(可空=永久)/lastUsedAt

### 服务 `src/services/`
- `projectPeople.ts` — 统一负责人解析：档案关联到项目现有账号、重复身份去重、最早现场状态合并；供任务/联系人/统计/风险/通知复用
- `activity.ts` — logActivity 异步写操作日志
- `dashboard.ts` — buildSummary/buildMyActions/buildSchedule 仪表盘聚合
- `demoSeed.ts` — seedDemoData/deleteDemoData（CLI 与试用共用）
- `financeEntries.ts` — 网页与 QQ 共用账目创建、人民币金额转分与混合身份校验
- `financeAudits.ts` — F1 账目快照捕获、字段级 diff 计算、审计记录写入/查询/计数与按权限隔离的 48h 相似账检查
- `financeSnapshots.ts` / `financeStatement.ts` — F2 结算快照前置检查、变脏检测、版本差额拆解与零泄露脱敏个人对账单（JSON/纯文本/CSV）
- `financeTransfers.ts` — F3 实付转款剩余净额守恒计算（`R_p = N_p - I_p + O_p`）、公款剩余现金、超付/争议核对标记与最小化剩余建议转账
- `meInbox.ts` — R1 跨活动「今天待我处理」8 模块并发容错聚合与权限零泄露过滤
- `projectClone.ts` / `template.ts` — R2 下一届结构选择性复制（时区日历日偏移换算、严格零私密残留白名单与幂等任务）
- `personRefs.ts` / `financeFiles.ts` — 经济身份历史归并、凭证归属与重试清理
- `personalInvites.ts` / `personBinding.ts` — 专属邀请签发、配额、绑定锁、提交恢复与清扫
- `roleDelegation.ts` / `trialIdentity.ts` — 角色委派与试用来源校验
- `stageAccess.ts` — 舞台报名批次级双轨权限判定与断言（角色权限 + managerUserIds/reviewerUserIds/deciderUserIds 委派）
- `stageRundowns.ts` — 流程单共用执行态守卫（`execOf`/`assertNotRunning`）与序列化（`itemJson`/`rundownJson`/`summaryJson`，含已采纳正式件 `adoptedDeliverables` 与 `latestRelease*`）
- `stageReleases.ts` — 流程单定稿发布业务层：预检硬阻断与软警告、结构化差异卡、FerretDB 安全两阶段提交（`staging → published` + `beforeCommitHook`）、回退重发、三岗严格脱敏视图（附双岗回执摘要）、`sha256` 增量播放包与 `.sh`/`.bat` 重命名脚本、被引用文件删除保护 `findProtectedReleaseFileIds` 与公开大屏定稿读取
- `stageReleaseAcks.ts` — 现场查表与双岗变更回执业务层：跨版本 `carried_over` 沿用计算、脱敏催确认文案、本人/管理者代记回执校验、幂等防重及旧版回执 `409 release_superseded` 拦截
- `stageSync.ts` — 报名到流程单三向差异预览/应用（严格白名单、时长偏移推算、FerretDB 乐观锁、`clientOpId` 幂等、维度 4 `syncSummary` 聚合与老流程单认领关联）
- `stageDeliverables.ts` — 正式交付件业务层：双轨权限（管理者/负责人/控台）、录用幂等建默认清单、退演关闭并吊销补交链、候选版去重追加不覆盖已采纳版、试播核验与采纳/免交、按对接人合并催补清单与流程单已采纳正式件映射
- `qqStageDeliverable.ts` — C2C 私聊正式件收件会话（触发「交件」/「取消交件」），支持绑定管理员与 `authorizedQqOpenIds` 双轨鉴权及 20 MB 超限引导
- `stageSignups.ts` — 网页与机器人共用节目校验、稳定编号原子分配与补齐、权限裁剪序列化、expectedItemRev 乐观锁更新、按版本归档旧票与活跃票数摘要、表格粘贴导入预览与 clientOpId 幂等应用、UTF-8 BOM 防公式注入脱敏/内部 CSV 导出
- `stagePublic.ts` — 舞台公开令牌签发/校验/吊销、表单配置标准化、回执可编辑判定与白名单序列化、试演媒体版本追加与外链校验
- `chunkUploads.ts` — 8 MB 公开试演音视频与正式交付件断点续传分片引擎（白名单、单文件/批次配额、IP/token 并发限制、`computeFileSha256`、令牌作废中止、24h 清扫）
- `qqMaterials.ts` — QQ 物料会话：项目/可见分类选择、附件暂存、结束保存资源与首版、取消/到期清理及实时权限复核
- `qqAttachments.ts` — QQ 附件下载：来源与重定向校验、大小限制、文件名处理
- `finance.ts` — 将混合身份交易转换为结算输入并汇总门票
- `financeKernel.ts` — 整数分摊、经营指标、亏损上限与超限回退、净额与资金缺口计算
- `financeRuleLogic.ts` / `financeRules.ts` — 规则投影、绑定冲突处理、单文档版本校验与保存
- `financeCsv.ts` — 收支与个人结算导出
- `mailer.ts` — nodemailer 发信，未配 SMTP 降级 console
- `notifications.ts` — notify 统一多渠道通知（email+webpush），排除触发者
- `permissions.ts` — ALL_PERMISSIONS(15 项) + PRESET_ROLES(4 预设角色) + grantPermissionToAllRoles（新权限点启动迁移，默认授予所有角色）
- `platformCrypto.ts` — 平台账号密码 AES-256-GCM（iv:tag:data）
- `preview.ts` — sharp 转 WebP 预览（≤800px、≤100KB）
- `materialVisibility.ts` — 物料可见范围逐级继承（资源→子类别→一级类别），用于网页、文件直链及 QQ
- `materialUploads.ts` — 物料 1 GB 分片上传会话、单用户 3 路活跃并发 + 50 个已完成暂存配额、偏移/大小校验、检查/消费与取消、过期暂存清理
- `materialBatch.ts` — M1 统一批量预览与入库引擎：可见性隔离、sha256 内容去重、resourceId/externalSourceKey/归一化名称匹配、四态分类、clientOpId 幂等与 expectedCurrentVersion 乐观锁单行退回重试
- `materialDeliveries.ts` — M2 实际交付版本锁定与送印追踪服务：实物送印（关联或新建实物）/纯线上交付、权限裁剪序列化（资料可见性与财务定金凭证隔离）、原单改版（revisionHistory）/另开加印批次、以及删除前 409 引用保护与活跃交付摘要聚合
- `materialReceipts.ts` — M3 分批到货验收与五口径守恒引擎：FerretDB 无事务下的条件原子更新 + 日志幂等补偿自愈、两批同车拆单、冲销纠错、补印/退款/接受差异结案及五口径进度聚合
- `risk.ts` — computeRisks 规则探测 + reconcileRisks 落库/通知 + computeHealth
- `session.ts` — 刷新令牌签发/轮换/吊销（30 天、上限 10）
- `storage.ts` — S3/本地双后端文件存取
- `template.ts` — 待办模板导出（相对偏移）/导入（锚点重算）
- `trial.ts` — trialLogin 派生独立演示环境；sweepExpiredTrials 24h 清扫
- `visibility.ts` — canSee/isVisible 可见范围判定
- `webpush.ts` — webpushChannel：VAPID 推送、410 清除失效订阅
- `qqApi.ts` — QQ 传输层：getAppAccessToken 缓存单飞、C2C/群消息发送（msg_type=0，被动回复 msg_id/event_id）
- `qqbot.ts` — QQ 绑定码生成/消费（单码、TTL、碰撞重试）+ QQ_GROUP_TYPES/QQ_GROUP_TYPE_KEYS（群精选 7 类权威清单）+ qqChannel（逐群类型订阅过滤 + 来源群定向 + 单聊全量，全败 throw）+ migrateQQGroupBindings（启动迁移存量单群绑定，index.ts 挂接）
- `qqEvents.ts` — QQ 事件分发 handleQQEvent（webhook 路由与单测共用）：帮助（优先于绑定与草稿、复用欢迎菜单）/绑定（项目码三步换绑——一个群同时只属一个项目，重复绑定重置全选 + 群内个人码）/解绑/群@报名、待办、记账与物料分发（已有会话接收本人确认/取消/序号；群聊 `@机器人 整理` 严格阻断引导私聊）（含全量 GROUP_MESSAGE_CREATE 按 bot 提及过滤）；C2C 单聊消息经 qqIntakeBatch/qqIntake/qqMaterials/qqStageDeliverable 分发（绑定与收集/导出优先于整理与录单，「交件」/「取消交件」与其余会话互斥，AI 未配置时仅 AI 解析静默禁用）；聊天记录导出分发（C2C 102 即时导出与收集模式「结束导出」附带可选整理提示并登记内存候选，群 103+「导出」需群已绑定项目；C2C 收集模式「开始/结束/取消导出」标记拦截——收集期间一切消息入档含 102/103、不进录单，qqCollectSession 存会话）；QQ_DEBUG_EVENTS=1 打印富类型事件/带附件消息原始载荷（联调 spike）
- `qqWebhook.ts` — QQ webhook 验签：Ed25519（appSecret 倍增取 32 字节 seed）op13 回包签名 / 事件回调验签（timestamp+rawBody）；事件 id 去重（500 条 FIFO）
- `qqChatExport.ts` — QQ 聊天记录导出：parseForwardPayload（102/103 → 归一化消息；实测 C2C 为顶层扁平文本，按缩进递归展开嵌套转发补 📁 标题、保留 1-based 序号/作者可靠性/时间戳/无下载 URL 的文件与音视频附件元信息、限深 3 超限标记 truncated、500 条截断）+ numberExportMessages/computeMessagesDigest + renderMarkdown（线性转录，引用块前置，文末附注块）+ collectDirectMessage（收集模式直发消息：图片即时抓取内嵌 base64、语音转写、视频/文件记元信息）+ exportMessagesToFile（embedRemoteImages 抓取远程图片内嵌 data URI、失败降级 `[图片] 文件名` 文本；UTF-8 BOM；storeBuffer + File 建档，projectId 可空=个人文件）
- `qqIntakeBatch.ts` — QQ 聊天记录主动整理与私聊核对引擎：导出完成后内存缓存 30 分钟剥离图片的待整理快照（零写库、零 AI），仅个人绑定账号私聊主动回复「整理」后落库 IntakeBatch、单活动直出/多活动选活动并绑定花名册、`sourceDigest` 防重与「仍新建」；支持私聊「确认 1、4 / 确认全部（强拦截账目）」「记账 N → 确认记账 N（近 7 天疑似重复预警、`confirmVersion` 校验与 `rev` 乐观锁原子抢占防重投）」「补件 N / 取消补件」「跳过 N / 取消本批（不级联删已生效记录）」「改活动」及语义/时间/代词防误判闸门与实时写权限复核
- `qqCollectSession.ts` — C2C 收集模式会话（纯内存 Map）：startCollect/getCollect（30min 惰性过期）/appendCollect（500 条上限截断）/endCollect/cancelCollect；重启丢失进行中会话
- `qqTodo.ts` — QQ AI 录单：群@任务消息 → parseTask 解析 → createTodo 建单（记录 qqSourceGroupOpenId 来源群）；@成员三层身份对照（member_openid→union_openid→昵称唯一）；msg_id 被动回复建单结果；单聊（C2C）录单 handleC2cTaskTodo：多「进行中」活动回序号列表选择归属（内存 pending 10min TTL，0 取消/越界重试/选中复核），单活动直达，C2C 无 mentions 不做指派
- `ai.ts` — QQ 消息 AI 解析（OpenAI 兼容 SDK，默认 DeepSeek deepseek-v4-flash）：classifyIntake 分流报名/待办/记账/歧义/闲聊，parseStageSignup/parseFinance/parseTask 提取结构化资料，extractIntakeBatch 限定单活动花名册做纯文本批量草稿提取；Flash 提示词按步骤判断并附完整 JSON 对照示例，待办直接提供活动本地时间与本周/下周日历，低随机性 JSON 输出及字段/时间校验，失败一律 null；客户端按 config.ai 缓存
- `qqIntake.ts` — QQ 录入会话与意图分流：节目选择项目/批次、预览确认、待审核建档；内存会话按群和稳定发送者隔离，个人权限或仅限舞台的群授权复核；控制回复不重新调用 AI
- `qqHelp.ts` — QQ 纯文本帮助：帮助/菜单/help 总菜单、绑定/待办/报名/记账/物料/导出六类主题、AI 可用状态与欢迎消息；不消费草稿、转发或附件说明
- `qqContext.ts` — QQ 稳定个人身份、项目实时写权限（signup/finance/material/todo）、会话键/消息串行与机器人提及归一化（qqMessageText 复用于帮助与控制回复）；@成员身份对照共用于待办与记账
- `qqFinance.ts` — QQ 单笔记账会话：真实提及转换引用，付款/收款与平摊身份映射，多项目选择、预览确认、绑定/角色复核；未指定人员时计入公款池，指定对象无法识别或需不等额分摊时引导至网页
- `todos.ts` — 待办建单共用逻辑：createTodo（成员校验+落库+动态+指派通知）、assertAssigneesAreMembers/todoAssignBody/todoLink（HTTP 路由与 QQ 录单共用）
- `workModules.ts` — buildSheet 任务单生成、moduleJson 序列化

### 测试 `tests/`（vitest + supertest + mongodb-memory-server，打真实路由）
- `security.test.ts` — API 禁止缓存、无效和超限 JSON 安全错误响应
- `globalSetup.ts` / `setup.ts` / `helpers.ts` — 全局共享内存 Mongo 实例 / 并发 worker 隔离库与独立上传目录 / 造号工具（createSuperAdmin/registerUser）
- `finance-rules.test.ts` 验证规则接口。`finance-kernel.test.ts`、`finance-demo.test.ts` 在无数据库测试项目中运行，算例见 `fixtures/finance-golden.json`
- 每域一个 `*.test.ts`：auth/admin/me/projects/invites/todos/todo-complete/todo-updates/template/finance/materials/files/physical/accounts/announcements/dashboard/onsite/workModules/stageRundowns/stageRundownRelease/stageOnsiteLookup/stageExecution/stageSignups/stageSignupGrid/stagePublicSignup/stageReviewDecision/stageRundownSync/stageDeliverables/customTools/open/lostFound/notifications/push/cron/trial/onboarding/qq/qq-help/qq-todo/qq-stage-signup/qq-materials-finance/qq-attachments/ai-intake/qq-webhook/qqExport/qqExportFailure/qqCollect/qqIntakeBatch/qqIntakeConfirm/intakeBatches/health

## 前端 `frontend/`

### 入口与基座
- `src/main.tsx` — Provider 挂载、PWA 注册、离线队列同步、demo 动态安装
- `src/App.tsx` — 路由表：公开 /login /register /lf/:token（失物招领公开页）、/screen/:token（现场大屏公开页）、/s/form/:token（自助报名公开页）、/s/receipt/:token（私人回执页）、/s/deliverable/:token（正式件补交页）；RequireAuth：/projects、/p/:id（ProjectHome）、/p/:id/intake 与 /p/:id/intake/:batchId（IntakeWorkbench）、/p/:id/onsite、/me、/help、/admin、/invite/:token、/p/:id/work-sheet/print、/dl/:id（导出文件下载页）
- `src/api/client.ts` — api/authorizedFetch/downloadFile/publicApi/uploadPublicStageMedia 与 ApiError（含 status/code/data）：Bearer 注入、401 单飞刷新重放；401 跳登录白名单 /invite/、/lf/、/screen/ 与 /s/（公开页）
- `src/auth.tsx` — AuthProvider/useAuth：login/logout/refresh、trialExpiresAt
- `src/theme.tsx` — ThemeProvider/ModeToggle/StylePicker/StyleSwatch：日夜 × 简洁/明快/anon tokyo（千早爱音樱粉+冲浪绿双色预览点）三档六态主题切换
- `src/crypto.ts` — PBKDF2(60万次)+AES-GCM 浏览器端加密（平台账号 user 模式）
- `src/types.ts` — 全部 API 共享类型
- `src/index.css` — Tailwind v4 三风格日夜六主题语义色、对比度令牌、`anon-tokyo`（千早爱音 `#ff8899` / `#73d9be`）专属视觉细节、画册排版基础类（`.editorial-*`）、批量预览/帮助中心容器查询响应式表格（`.material-batch-table-wrap` / `.docs-table-wrap`）及帮助中心原生 Scrollspy 样式（`.docs-toc-nav`）
- `public/theme-init.js` — 首屏防闪烁内联脚本：同步应用日夜模式、`data-style` 与对应主题色 `<meta name="theme-color">`
- `src/vite-env.d.ts` — Vite / vite-plugin-pwa 客户端类型引用
- `src/lib/datetime.ts` — 本地时间格式化 + 活动倒计时 + 开展倒排换算（daysBeforeLocal）
- `src/lib/offlineQueue.ts` — 离线 POST 队列（按会话隔离，现场模式用）
- `src/lib/stageOfflineCache.ts` — 舞台定稿离线安全缓存（按 userId+projectId+rundownId+view 隔离）、本机固定行与离线回执同步队列（联网先校验版本防旧回执误消除、403 清项目缓存、登出/换号全清）
- `src/lib/push.ts` — Web Push 订阅管理
- `src/lib/toolLaunch.ts` — 自定义工具启动令牌投递（fetchLaunchToken + registerLaunchTarget 握手：校验 source/origin 后回发 anon:launch，5 分钟过期自动清除；canDeliverViaOpener 判定 opener 通道可用性，不可用时该 URL fragment `#anon_launch=` 兜底投递，插件侧即读即抹）
- `src/lib/pwaInstall.ts` — PWA 安装状态管理（模块级捕获 beforeinstallprompt——SW 已激活回访中事件早于 React 挂载；installed/canPrompt/dismissedOnce/available，demo 构建期恒隐藏；promptInstall 等 userChoice 落地才作废一次性事件）
- `src/lib/permissions.ts` — PERMISSIONS 权限点清单（与后端 ALL_PERMISSIONS 对齐；RolesTab 矩阵/自定义工具 scopes/ApiKeysCard 勾选区共用）
- `src/lib/utils.ts` — cn() 类名合并

### 页面 `src/pages/`
- `Login.tsx` / `Register.tsx` — 登录 / 邀请码注册（演示模式一键进入、表单错误提示；与 InviteAccept 共用 AuthShell）
- `Projects.tsx` — 我的活动列表：顶部可折叠 R1「今天待我处理」跨活动工作台（`MePendingInbox.tsx`）、R2「从往届复制结构」两步向导（`ProjectCloneWizardDialog.tsx`）、总览内联统计、名称/说明/阶段搜索、健康状态与进度卡片
- `ProjectHome.tsx` — 活动工作区壳层：桌面企划册四组书脊目录栏（底部含现场模式与主题/账号控制）、移动端 5 格固定底栏（看板/待办/财务/物料/更多，无财务权限自动收为 4 格）及含风格日夜切换的「更多板块」抽屉；PWA 指引由本页持有
- `OnsitePage.tsx` — 现场模式：顶栏含主题切换、舞台定稿查表入口（不受 ±24h 限制，支持 `?lookup=<rid>` 全宽免计时查表与双岗回执）、签到/完成/异常上报（离线入队）、舞台执行卡（可选计时模式，按 tools:manage 显隐）、失物登记入口（复用 LostFoundItemDialog，按 myPermissions 显隐）、30s 轮询
- `WorkSheetPrint.tsx` — 现场排班单打印页（按人/全员 A4 分页，现场岗位表格）
- `DownloadFile.tsx` — 导出文件下载页（QQ 聊天记录导出链接落点）：进入即带登录态触发下载，失败可重试
- `Me.tsx` — 个人资料及响应式联系方式表单、推送设置/QQ 通知绑定/API 密钥/界面偏好
- `Admin.tsx` — 超管邀请码管理
- `InviteAccept.tsx` — 接受项目邀请（AuthShell 壳，错误/信息/加载三态在壳内）
- `PublicLostFound.tsx` — 失物招领免登录公开查找页（/lf/:token，搜索+状态筛选+照片；头部品牌行）
- `PublicStageForm.tsx` — 手机自助报名 4 步向导公开页（/s/form/:token，4:30 确认弹窗、8 MB 断点续传或外链、隐私勾选与一次性回执）
- `PublicStageReceipt.tsx` — 私人报名回执与修改公开页（/s/receipt/:token，原生 Range 视频回放、历史版本、截止前/限时重开修改）
- `PublicDeliverableUpload.tsx` — 专属正式件免注册补交公开页（/s/deliverable/:token，单交付项要求、最新失败反馈、8 MB 断点续传、重复文件 409 确认与规格补充，禁下载已采纳件）
- `RundownScreenPage.tsx` — 现场大屏免登录公开页（/screen/:token，强制深色投屏：当前节目/时钟/紧急公告位，10s 轮询）
- `DocsPage.tsx` — 帮助中心：桌面三栏布局（左侧四分组目录 + 正文 + 右侧原生 `scroll-target-group` Scrollspy 吸顶小节目录与 `IntersectionObserver` 兜底）、移动端紧凑吸顶搜索与分组下拉、URL `?chapter=&section=` 同步与小节直链分享、按分工角色速查折叠面板、多词加权全文检索（支持 `/` 聚焦与高亮跳转）、一键复制 QQ 指令卡片、容器查询响应式表格、原生 `<details>` 折叠 FAQ、上下章翻页与截图放大预览

### 通用组件 `src/components/`
- `Layout.tsx` — 主布局：非活动页面简洁顶栏（桌面+手机均可直接切换风格/日夜）、活动页移动端轻顶栏（含调色盘直选与展开三档风格的头像菜单）、跳到主要内容、跨页导览入口及横幅
- `FormOverlay.tsx` — **弹层规范核心**：所有含输入框的弹层一律经此渲染浮动居中 Dialog（禁底部 Sheet 表单）
- `AuthImg.tsx` — 鉴权图片（useAuthorizedObjectUrl → objectURL）
- `AuthMedia.tsx` — 鉴权 PDF/音视频/Markdown 预览（iframe/video/audio/react-markdown + useAuthorizedObjectUrl；previewKindOf 按 mime+扩展名归类）
- `DemoBadge.tsx` / `DemoBanner.tsx` — 演示站避让移动导航且指针穿透的角标 / 响应式横幅与示例数据还原
- `TrialBanner.tsx` — 试用横幅（数据销毁倒计时）
- `PushBanner.tsx` / `PushSettingsCard.tsx` — Push 提示条 / 订阅开关卡
- `QqBindCard.tsx` — Me 页 QQ 通知卡：未启用提示 / 生成绑定码（大字码+指引）/ 已绑定后生成群绑定码 / 解绑清除页面旧码
- `PwaInstallGuide.tsx` — PWA 手动安装指引弹层（iOS 分享路径 / 浏览器菜单路径两版；由 ProjectHome 挂在「更多」Sheet 外）
- `ApiKeysCard.tsx` — Me 页 API 密钥卡：自助生成（项目+实有权限点+30 天/永久）、一次性原文展示复制、列表与撤销
- `Toaster.tsx` — sonner 封装；`Logo.tsx` — 品牌标识（应用图标 /icons/icon-192.png + ANON 字样，size/wordmarkClassName props，顶栏/AuthShell/公开页共用）
  `AuthShell.tsx` — 认证/邀请页共用壳：桌面不对称画册扉页（`anon-tokyo` 含樱粉→冲浪绿双色渐变短线）与无框居中表单、全端调色盘与日夜切换、移动端左对齐品牌头
- `help/content.ts` — HELP_CHAPTERS 结构化帮助教程（4 分组 13 章，含角色速查、可复制指令、步骤/要点/响应式对比表/提示框/折叠 FAQ/高清截图元数据，完整覆盖全流程与 A1–R2 全部功能）
- `onboarding/OnboardingDialog.tsx` — 首登三页幻灯；`onboarding/tour.ts` — driver.js 自动跳页的全模块高亮（14/13 步，有财务权限步并按权限过滤；无活动使用精简版）
- `ui/*.tsx`（21 个）— shadcn/radix 基础组件封装；输入弹层经 FormOverlay，sheet 仅供无输入操作；共享响应式触控尺寸、语义色、卡片间距和弹层关闭控件；badge 含状态变体，list-row 为列表行共享容器

### 活动板块 `src/components/project/`（挂在 ProjectHome，直调对应后端域）
- `DashboardTab.tsx` — 活动看板聚合、个人视角/活动全貌切换、指标带与待处理风险分栏、持久化顺序/折叠/隐藏（内嵌公告/里程碑/阶段步进）
- `TodosTab.tsx` + `TodoFormDialog.tsx` + `TodoActionSheet.tsx` — 待办列表无框筛选与细横线分组、错误/加载/空态、报进度与表单（日期支持开展倒排）
- `FinanceTab.tsx` — 账目与结算、分账规则切换及门票设置，金额格式化见 `src/lib/financeMoney.ts`
- `finance/{FinanceOverview,FinanceSettlement,FinanceTransactionList}.tsx` — 经营汇总、净额拆解与资金流、收支明细
- `finance/{FinanceEntryOverlay,FinanceAttachDialog,FinanceAmendDiffDialog,FinanceAuditHistoryDrawer,SnapshotDiffPanel,PersonalStatementDialog,TransferRecordDialog,TransferListPanel,ExpenseAllocationEditor,FinanceRulesPanel,FinanceExportDialog}.tsx` — 记账（稍后补凭证与 48h 相似账提醒）、原账补传凭证、两步变更前后对照与冲突刷新、更正记录时间线、结算版本快照与差额对比、脱敏个人对账单、实付转款与剩余差额追踪、分摊校验、规则试算与冲突处理、CSV 导出。配图见 `public/help/{tab-finance,finance-edit-amount,finance-rules}.png`
- `MaterialsTab.tsx` — 两层分类联动筛选（「本分类及子分类 / 仅本分类」）、规格组快速筛选、搜索排序、分类管理、批量上传入口、资料编辑（含规格组/规格标签）上传与预览；文件资料卡片（并列展示最新/已送印双标与交付后更新提醒）、版本切换、确认送印入口与可见范围弹窗；实物入口及帮助截图 public/help/materials-*.png
- `MaterialBatchUploadDialog.tsx` — 批量上传/换稿宽弹层：多文件拖放与 3 并发分片暂存、原生 progress 进度、四态智能匹配预览表（容器查询响应式堆叠）、新旧缩略图并排对照、规格组归集与版本冲突单行重试
- `DeliveryFormDialog.tsx` — M2 确认送印/标记交付与交付后有更新决策弹层（原单改版 vs 另开加印批次）
- `ReceiptFormDialog.tsx` / `DefectResolveDialog.tsx` — M3 分批/同车多批到货验收守恒表单（含现场破损照片）与破损/差异结案弹窗（补印/退款/接受差异）
- `PhysicalTab.tsx` — 实物分类/台账/状态/日志与送印/交付分批验收追踪列表（有缺口筛选、五口径进度条、验收明细、破损处理与冲销纠错）
- `AccountsTab.tsx` — 平台账号细线分栏增删/密码揭示
- `MembersTab.tsx` — 人员花名册、单人和批量录入、邀请、归档、分账状态与手动关联复核；`RolesTab.tsx` — 角色权限；`TaskAssigneePicker.tsx` — 待办与现场共用的混合人员选择器
- `SettingsTab.tsx` — 活动基本信息 + 阶段管理（StageManager）+ QQ 群通知卡（QqGroupCard：多群列表、逐群 7 类订阅与全员舞台报名授权即时保存、绑定码生成）
- `WorkTab.tsx` — 现场岗位管理/我的排班确认/打印排班单
- `AnnouncementManager.tsx` — 公告发布/置顶/确认名单
- `MilestoneSection.tsx` / `StageStepper.tsx` / `StageManager.tsx` — 里程碑 / 阶段进度条 / 阶段增删排序
- `VisibilityPicker.tsx` — 可见范围选择器（成员+角色勾选，多 Tab 复用）
- `ToolsTab.tsx` — 工具箱容器（URL query 同步内置工具：舞台时间编排/舞台报名审核/失物招领卡片；自定义工具卡片网格 + ⋯ 管理菜单 + 添加自定义工具卡）
- `tools/CustomToolEmbed.tsx` / `tools/CustomToolDialog.tsx` — 自定义工具页内 iframe 视图（开放页眉+返回全部工具；sandbox + postMessage 握手）/ 新建编辑弹层
- `tools/StageRundownTool.tsx` + `ProgramFormDialog.tsx` + `ExecutionPanel.tsx` + `ScreenShareDialog.tsx` + `StageClaimLinksDialog.tsx` + `PostAssignmentsDialog.tsx` + `ReleasePublishDialog.tsx` + `ConsoleMediaPackDialog.tsx` + `StageLookupView.tsx` + `ReleaseAckBanner.tsx` — 流程单编排（URL `rid`、`定稿 vN` 徽章、来源编号/换台/控台备注、已采纳正式版徽章与快捷正式件入口、岗位委派、定稿预检差异发布与回退重发、增量播放包与三岗脱敏导出、免计时分岗定稿查表与双岗变更回执/代记/离线缓存、待接收选单横幅与老条目认领关联）/节目表单/导出/执行控台/大屏分享管理
- `tools/StageSignupTool.tsx` + `SignupGridView.tsx` + `SignupTableImportDialog.tsx` + `SignupBatchAccessDialog.tsx` + `StageFormConfigDialog.tsx` + `SignupItemDialog.tsx` + `SignupReviewDialog.tsx` + `SignupReviewWorkbench.tsx` + `SignupDecisionDialog.tsx` + `StageSyncPreviewDialog.tsx` + `DeliverablesDrawer.tsx` + `DeliverableRemindersDialog.tsx` + `stageConflicts.ts` — 负责人总表（冻结列/排序/方向键/内联编辑/409 冲突对照/换台与冲突定位/正式件与排期状态筛选）、表格粘贴列映射导入、批次委派、自助报名配置与重发回执、一屏审片工作台（按版本投票/历史归档/标坏催补模板）、拍板/候补/撤销/退演弹窗（422 无试演片强确认）、三向差异同步与双角色待接收选单、正式交付件管理抽屉（规格/QQ授权/试播/采纳/免交/补交链）、催补清单弹窗、双口径 CSV 导出、移动端卡片与只读详情抽屉
- `components/stage/{StageMediaUploader.tsx,stageDuration.ts}` — 公开报名与回执共用的 8 MB 断点续传音视频上传器及 `mm:ss` / 小数分钟待确认解析工具
- `tools/SwipeRow.tsx` — 触屏侧滑操作行；`tools/rundownExport.ts` — 时间推算/文本/PNG 导出及三岗脱敏定稿导出、播放包清单与 `.sh`/`.bat` 下载（纯前端）；`tools/rundownExecution.ts` — 执行态推算纯函数（延误/超时/预计时间/实时级联推算开始与结束）
- `tools/LostFoundTool.tsx` + `LostFoundItemDialog.tsx` + `LostFoundClaimDialog.tsx` — 失物列表/登记表单(multipart 单照片)/认领备注弹层 + 公开分享开关卡

### 演示站 `src/demo/`（`npm run build:demo`，浏览器内 mock 全部 /api）
- `install.ts` — installDemo：包装 window.fetch 拦截 /api/*；恢复 sessionStorage 内存库并清理会话遗留文件；resetDemo 等待在途请求及文件回收后清除会话
- `router.ts` — def/route：`:param` 模板路由 + 80ms 延迟；Ctx 透传 Authorization 头（open/me 识别 anonk_demo_*）
- `seed.ts` — buildSeed（DB_VERSION=18）：相对当前时刻生成演示数据（含两层物料类别、未注册成员档案、舞台报名稳定编号/委派、归档历史票数与候补 #1、自助报名体验令牌 demo-stage-form / demo-stage-receipt、S1 无变化 / S2 三向冲突与待接收选单 ssp-01、S1 正式件已采纳 v2 + 失败 v3 / S2 待试播与缺件及补交链令牌 demo-deliverable-token、`sr-01` 已发布定稿 v1 含双岗委派与控台已确认/催场待确认回执态，演示实时 `media_replaced` 差异、增量播放包与现场查表回执、两条自定义工具种子）
- `types.ts` / `helpers.ts` — Db/Ctx/Handler 类型 / 错误信封·权限·文件存取；大文件 IndexedDB 持久化、共享锁保护活跃标签页、删除与孤立文件回收
- `aggregate.ts` — R1–R7 聚合（注释标注移植自后端哪个服务）
- `handlers/*.ts`（16 个）— 按域复刻后端路由：auth/projects/externalMembers/todos/finance/materials/physical/accounts/dashboard/work/stageRundowns/stageSignups/customTools/open/lostFound + index.ts 合并路由表
- `handlers/finance.ts` — 演示记账、门票、规则、试算及 CSV。`financeKernel.ts`、`financeRuleLogic.ts` 与 `financeCsv.ts` 对齐后端，`people.ts` 解析混合身份
- `pwa-register-stub.ts` — 禁 SW 防缓存干扰 mock

### 构建与脚本
- `vite.config.ts` — React+Tailwind+VitePWA；demo 模式摘 SW 并 stub pwa-register
- `scripts/check-session-security.mjs` — 会话与上传隔离、刷新并发及跨标签页互斥回归（15项）
- `scripts/patch-sw.mjs` — 构建后向 sw.js 追加 Web Push 处理
- `scripts/capture-help-screenshots.mjs` — Playwright 重生成帮助截图
- `scripts/generate-icons.mjs` — sharp 生成 PWA 图标
- `nginx.conf` — 8080 静态 + SPA 回退，/api/ → backend:4000（1025m 请求体上限，支持物料分片及长上传等待）
- `Dockerfile` — 两阶段：构建 dist → nginx-unprivileged 托管

## 边缘与部署
- `worker/src/index.js` — Cloudflare Worker 入口：/api/* 反代 ORIGIN（改写 X-Forwarded-For），静态走 ASSETS + 安全头；QQ webhook `/api/qq/webhook` op13 验证在边缘签名应答、op0 事件边缘即时回 `{"opcode":12}` 后 waitUntil 回源处理（secret 存 Worker secret `QQ_BOT_APP_SECRET`），其余帧回源
- `worker/wrangler.toml` — ORIGIN/ASSETS 绑定、SPA 回退、run_worker_first
- `docker-compose.prod.yml` — 生产全栈：postgres + ferretdb + minio + backend + frontend
- `docker-compose.yml` — 开发：仅 mongo:7
- `backend/Dockerfile` — tsc 编译 + 仅生产依赖，非 root，挂 uploads 卷
- `.github/workflows/dependency-scan.yml` — osv-scanner 依赖漏洞周扫
- `backend/.env.example` — 环境变量样例（数据库/认证/SMTP/VAPID/S3/加密密钥）
- `docs/tutorial.md` — 从零筹备到现场执行的全流程实战使用教程（与按模块拆分的 `docs/features.md` 互补）
- `docs/openapi.yaml` — OpenAPI 3.0 机器可读规范（201 操作；与 app.ts 挂载表经 `check-openapi-coverage.ts` 双向比对，接口语义以 docs/api.md 为准）

## 走查脚本 `.walkthrough/`（不入库的 Playwright 工具集）
- 截图生成：`help-screenshot*.mjs`（帮助中心 tab-*.png）、`stage-signup-shots.mjs` 等
- 功能走查：`stage-signup.mjs`、`stage-rundown.mjs`、`stage-execution.mjs`（执行模式+现场大屏）、`custom-tools.mjs`（自定义工具 + OpenAPI/Me 页密钥全流程）、`onsite-walkthrough.mjs`、`nav-layout-verify.mjs`、`security-verify.mjs` 等约 30 个，输出 PASS/FAIL
- 冒烟：`smoke/prod-smoke.mjs`、`pwa-smoke.mjs`
- 调试：`debug-*.mjs` 约 20 个临时复现脚本；`shots/` 为截图产物
