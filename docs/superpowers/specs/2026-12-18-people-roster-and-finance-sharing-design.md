# ANON 人员管理重构与财务分账系统设计方案

> **文档状态**：已冻结定稿（v2 · 全部 6 项业务决策已采用推荐默认方案；阶段一 `feat/people-roster` 已合并发布上线；阶段二 `feat/finance-sharing` 已完成编码、测试与分支预览，2026-12-19 确认合并）
>
> **基准代码**：`main` · `4912b36` · 2026-12-18  
> **输入文档**：  
> - Codex Astra 深度调研报告（`/tmp/agy-dispatch/anon/20261218-110829-336-research/result.md`）与调研修订补注（`revision-notes.md`）  
> - Codex Review 独立评审报告（`/tmp/agy-dispatch/anon/20261218-113413-350-review/result.md`）  
> **实施拆解**：两阶段功能分支 —— 阶段一 `feat/people-roster` → 阶段二 `feat/finance-sharing`

---

## 一、方案总览与范围边界

### 1.1 目标与核心原则

本方案覆盖 ANON 两项高协同演进：

1. **部分 A（人员管理重构）**：以「单账号优先」降低活动立项门槛，将现有「成员」与「未注册协作者」合并为单张统一**「人员」花名册**；支持单人快速连录与多行批量录入；为预录入人员签发**一次性专属邀请链接**，在公开脱敏落地页完成受控新注册或老账号登录并自动归并身份；将未绑定人员能力扩展至全站业务模块（新增**实物负责人**与**财务付款人/分摊人/结算**）。
2. **部分 B（财务分账规则与单笔自定义分摊）**：在「财务」板块内新增由严格 `finance:manage` 权限控制的**项目级公款池分账规则**（参与模式、自由权重、正常/免亏/封顶亏损承担、刚性优先固定补贴、超限按原权重回退）与**单笔支出自定义分摊**（公款池 / 指定均摊 / 按权重 / 按具体金额），并提供可逐分验证守恒的结算明细拆解、资金缺口分离与预警。

核心架构原则：
- **不推翻既有身份实体边界**：保留 `User`（全局账号）、`Membership`（活动成员权限与岗位）、`ExternalMember`（预录入人员与专属邀请状态）三者职责分离；未绑定人员不创建占位 `User`、不授予登录或 API 密钥能力。
- **双通道统一解析（单次构造、按权投影）**：`ProjectPeople` 一次加载活动人员目录后，按权限投影到花名册/项目详情/通讯录；同时严格区分「**协作权限目录**（仅活跃成员有效）」与「**财务经济身份目录**（离项与归档人员的债权债务永久保留且关联关系不回退）」。
- **单文档原子配置 + 统一可恢复状态机**：采用项目级单文档 `FinanceRuleSet` 替代逐人多文档规则，消灭整表发布半写入；三种绑定入口（新注册 / 老账号接受 / 手动关联）共用一套单文档 CAS 锁、暂态隔离与清扫前滚/回滚状态机。
- **纯函数结算内核 + 全链路整数精度**：全部金额以整数分、权重以 4 位小数定点整数及 `BigInt` 运算，前后端展示与导出统一整数商余格式化 `formatCents`，严格满足守恒恒等式 $\sum_i N_i + U = T$ 且可执行拨付永不超出可用公款现金。
- **视觉与工程约束零分叉**：严格延续 ANON 既有「画册 Editorial」样式系统（`minimal` / `playful` / `anon-tokyo` 三风格 × 日夜六态令牌、`.editorial-*` 基础类）、全输入弹层经 `FormOverlay` 渲染、规避已知 FerretDB 风险特性并在实机镜像验证。

### 1.2 非目标（本周期明确不做）

- 不引入全局统一 `ProjectPerson` 独立集合迁移全库历史引用。
- 不引入邮箱验证码注册流（ANON 的 SMTP 为可选静音渠道；改由全局免码签发资格控管 + 256-bit 一次性链接 + 短有效期 + 防提权与角色快照保护）。
- 不做多套历史分账方案的「结算快照冻结」（保留 `FinanceRuleSet.revision` 与未来叠加 `FinanceSnapshot` 的扩展位，首版采用基于当前规则的动态重算）。
- 不在 QQ 机器人首版中支持自然语言不等额/按比例单笔分摊（明确引导至网页操作，禁止静默降级）。
- 不改变「通用项目邀请链接（`ProjectInvite`）」必须已有账号登录后加入的准入门槛。

### 1.3 风险工程防线总表（覆盖调研 6 项 + 评审 9 项 P0 阻断项）

| 编号 | 风险项 | 工程防线定案 | 落地章节 |
|---|---|---|---|
| **P0-01** | 租约接管竞态与提交不确定性 | 1. 持锁期间所有写操作必须检查 `matchedCount === 1` 或返回文档非空；<br>2. 最终提交条件同时校验 `_id`、`projectId`、`bindingState: 'processing'`、`bindingOpId`、`bindingTargetUserId`、`inviteGeneration`；<br>3. 网络超时/提交异常不确定时先重读持久化文档：若已提交指向本账号则前滚激活，否则才回滚；激活账号/成员前必核已提交档案指向本账号；<br>4. 接管超时锁采用原子 `findOneAndUpdate(..., { returnDocument: 'before' })` 取回被接管旧操作的真实 `bindingOpId`/`bindingTargetUserId`，严禁依赖预检旧值；清扫/接管/补偿仅清理自己持有或明确归属旧 `bindingOpId` 的产物。 | §2.3、§3.4、§7.3 |
| **P0-02** | 老账号失败残留权限、清扫盲区与 `pending_invite` 全局围栏 | 1. `Membership` 增加可选 `status?: 'active' \| 'pending_bind'`（缺失默认为 `'active'` 零迁移兼容）及 `bindingOpId?: string \| null`；新建成员在提交前写 `status: 'pending_bind'`，`loadMembership` 与全站协作目录严格过滤非 `'active'` 成员；提交成功后置 `'active'`，失败仅精准删 `{ projectId, userId, status: 'pending_bind', bindingOpId }`；<br>2. 清扫器改为直接扫描 `ExternalMember` 超时 `bindingState: 'processing'`（统一覆盖 `register`/`accept_existing`/`manual_link` 三入口）+ 孤儿 `pending_invite` User 与 `pending_bind` Membership；旧 `ProjectInvite` 同步改写为「先原子抢占 `acceptedBy` + 失败补偿 `$unset`」；<br>3. `pending_invite` 围栏贯穿登录、refresh、`authRequired`(JWT)、API Key 校验、tool-launch 兑换、QQ 身份解析与所有人员候选查询。 | §2.1、§2.2、§3.4 |
| **P0-03** | 免码注册改变全站账号准入制度 | 任意正式用户可建项目成主办会引发链式免码注册风险。新增独立于项目角色的**全局免码签发资格控管**（默认仅超管或获超管授权的账号/项目可签发「免系统邀请码直注」链接；未获授权项目的专属链接仍支持老账号登录绑定或配合系统邀请码注册），并叠加账号/项目/全局三层日配额与来源审计；存量 `User.registeredVia` 保持缺失（归类 `'legacy'`），不事后臆测。 | §2.1、§3.1、§3.3、§1.5 |
| **P0-04** | 试用环境多项目与崩溃残留隔离不足 | 在 `User` 与 `Project` 上显式持久化 `isTrial: boolean`（新建项目继承 `req.user.isTrial`），并兼容 `TrialSession` 回溯旧数据；签发、注册、老账号接受、手动关联统一双向拦截（禁试用项目签发免码链接、禁正式账号入试用项目、禁试用账号绑正式档案）；`deleteDemoData` 清理覆盖试用账号派生的**全部**项目及 `FinanceRuleSet` / `ExternalMemberBatchReceipt` 等新集合。 | §2.1、§2.4、§3.3、§7.3 |
| **P0-05** | 角色编辑与资源可见范围间接提权 | 统一收敛角色创建/编辑/删除、成员改角色/移除、档案角色指派与邀请签发/消费 6 处权限：非 `project:manage` 管理员均须过权限子集校验、不可修改/降权/移除高权成员、不可指派被项目 `visibility.roleNames` 白名单引用且本人未持有的角色；邀请签发固化 `inviteRolePermissionsSnapshot`，消费时校验角色仍存在且权限集未扩大（扩大即失效需重发）；角色删除后恢复归档档案自动清空失效 `roleName`。 | §2.3、§3.1、§3.3 |
| **P0-06** | 财务严格权限响应反推泄露 & API Key 工具启动越权 | 1. 严格 `finance:manage`（不接受纯 `project:manage` 旁路，仅超管例外；API Key 须显式含 `finance:manage` scope）独享：`FinanceRuleSet`、冲突快照、试算、**`perPerson`/`perUser`、成员间转账、公款拨付/缺口建议、按人结算 CSV**；仅含 `project:manage` 无 `finance:manage` 时仅可见基础经营指标与账目列表/门票，严禁返回逐人净额防反推权重/补贴；<br>2. 在 `POST /api/projects/:id/custom-tools/:toolId/launch` 补加 `rejectApiKey`，封堵低权 API Key 借工具启动令牌换发高权密钥。 | §3.1、§3.3、§7.3 |
| **P0-07** | 财务凭证附件删账/离项后鉴权失效 | 在 `File` 持久化 `purpose: 'general' \| 'finance_attachment' \| 'material'` 与 `ownerEntityId: ObjectId \| null`；财务上传即写 `purpose: 'finance_attachment'`，记账成功回填 `ownerEntityId`（失败即清理）；`GET /api/files/:id` 先验活跃 `Membership`（离项创建者禁下载），再对 `finance_attachment` 要求关联交易存在且调用者具严格 `finance:manage` 或为现存交易 `createdBy`（无主/删账后一律拒下）；删交易时同步删附件与对象（失败入可重试清理队列），并回填存量财务附件。 | §2.6、§3.1、§3.3 |
| **P0-08** | 多文档规则保存半写入与版本漂移 | **架构简化**：取消逐人多文档 `FinanceRule` + `Project.financeRuleRevision`，改为独立集合项目级单文档 **`FinanceRuleSet`**（`{ projectId: 1 }` 唯一索引，内嵌 `revision`、`rules[]`、`conflicts[]`）；整表保存、绑定归并、冲突解决均基于 `{ projectId, revision }` 单文档 CAS 原子完成，且每条规则通过逐项差量比对精确维护 `source: 'default' \| 'explicit'`。 | §2.8、§3.1、§3.4 |
| **P0-09** | 无人担亏资金缺口导致虚假公款拨付 | 严禁生成超出可用公款现金的拨付指令；结算清晰拆分为 `availablePoolCashCents`（当前可用公款）、`executablePayouts`（可立即执行的公款拨付，总和严格 `<= availablePoolCashCents`）、`unfundedPayables`（资金缺口/待筹资应付）、`fundingGapCents`、`poolCollections`（缴回公款）与带符号 `unallocatedCents`；补齐无门票亏损、补贴超额、部分门票不足三组黄金算例。 | §4.3、§4.4、§4.5、§5.2 |
| **P0-原** | 财务归并重复键覆盖 & 离项净额消失 & FerretDB/Mongoose 9 | 1. 历史交易按原始明细先算整数分，再按经济身份 Key **累加归并**；<br>2. `loadFinancePeople()` 永久保留离项与归档人员的债权债务且绑定映射不因离项回退；<br>3. 实施前对齐锁文件 Mongoose `9.13.4`；规避已知 FerretDB 风险特性并在实机记录镜像 digest 验证。 | §2.9、§4.1、§4.4、§7.3 |

### 1.4 边界决策全量定案表（覆盖 Astra §13.3 `A1–A10` 与 `B1–B14`）

| 编号 | 边界问题 | 修订后定案 | 依据与影响 |
|---|---|---|---|
| **A1** | 已绑定人员能否归档 | 已绑定成员沿用「移出活动 (`DELETE /members/:userId`)」；未绑定/待加入档案支持归档/恢复；账号离项后其曾关联档案标记「已离项」，不可变回未绑定或重邀。仅展示有真实历史来源（曾关联档案、有财务记录或显式规则）的离项行，且对普通成员脱敏邮箱与联系方式（P1-07）。 | 权限边界清晰，且不向普通成员扩大离项者个人隐私披露。 |
| **A2** | 已绑定成员联系方式编辑权 | 全局 `User.contacts` 仅由本人于 `/me` 维护；活动管理员在花名册仅编辑本活动 `roleName` 与 `duty`。 | 防止跨项目全局资料被单一活动管理员篡改。 |
| **A3** | 手动关联与专属绑定时的联系方式处理 | ① 专属邀请新注册：自动继承预录入联系方式至 `User.contacts`；② 老账号主动接受专属邀请：登录后先在界面展示预录入联系方式清单，**由本人勾选确认**（校验档案版本 `profileVersion`）后，在绑定提交完成之后作尽力同步写入 `User.contacts`（同步失败仅提示手动补填，**绝不回滚**已完成绑定，P1-02）；③ 管理员手动关联：**不修改**全局 `User.contacts`（仅本活动通讯录去重合并）。 | 兼顾用户知情同意、事务解耦与既有测试 `external-members.test.ts:176`。 |
| **A4** | 一账号关联多份档案 | 允许。花名册收拢为单行；岗位按 `dutyMergedFromIds` 幂等去重合并；同账号并发绑定多档案时，`Membership` 岗位合并与 `FinanceRuleSet` 冲突追加均走单文档 CAS 重试（P1-13）。 | 兼容历史误录多档与并发合并。 |
| **A5** | 发出专属邀请后编辑档案 | 改姓名/岗位/联系方式：递增 `profileVersion` 但保留有效邀请（老账号确认联系方式时核验版本）；改 `roleName` 或归档档案：**强制立即作废**当前邀请并返回 `invitationRevoked: true`。 | 防止权限被静默调高或联系方式在确认前被篡改。 |
| **A6** | 专属邀请认证强度与免码资格 | 256-bit 随机 token（仅存 SHA-256）+ 默认 72h（高危角色建议 24h + 警示条）+ 角色权限快照（P0-05）+ **全局免码签发资格控管**（P0-03）+ Fragment 传参（默认，含粘贴恢复兜底，P1-01）。 | 堵住免码账号无限扩散与高权链接泄露。 |
| **A7** | 防提权（含角色管理与可见范围） | 见 P0-05：覆盖角色 CRUD、成员改角色/移除、档案角色指派、邀请签发与消费全链路，含权限子集、原角色保护与 `visibility.roleNames` 可见白名单保护。 | 形成无死角防提权闭环。 |
| **A8** | 批量录入部分失败与幂等 | 单次上限 100 行，持久化幂等表 `ExternalMemberBatchReceipt`（`{ projectId, actorId, idempotencyKey }` 复合唯一索引 + `requestHash` + 逐行结果，24h 清理，P1-05）；同键同摘要重放原结果，同键异摘要返 `409`；部分失败按稳定 `rowIndex` 原地重试；允许同名（预检黄标不阻断）。 | 网络重试不重复建档，部分失败无需整批重填。 |
| **A9** | 试用环境隔离 | 见 P0-04：`User.isTrial` + `Project.isTrial` 持久化继承 + 双向拦截 + 全派生项目级联清理。 | 彻底隔绝试用环境与正式环境。 |
| **A10** | 专属邀请原文展示与链接承载 | 服务端仅存 SHA-256 哈希，原文仅在签发时展示一次；默认 URL Fragment `/invite/person#<token>`（读取后立即清理地址栏 hash，凭证仅存当前页面内存；若被 IM 截断，页面提供粘贴完整链接/口令的恢复输入框，P1-01；微信/QQ 内置浏览器列为必验项）。 | 防日志/Referer 泄露并具备截断恢复能力。 |
| **B1** | 绑定已有活动账号时的规则合并 | 首次入项（账号原不在活动内且无规则）：在 `FinanceRuleSet` 单文档内将原档案规则（未显式配置则固化为 `participates: false`）原子迁至目标账号；绑定已有活动账号：保留账号现有规则，若档案存在 `source: 'explicit'` 且与账号规则不同的配置，则推入 `FinanceRuleSet.conflicts[]` 由财务管理员逐项独立裁决（P1-13）。 | 避免未绑定默认态绑后变参与，也不覆盖老成员约定。 |
| **B2** | 多份档案补贴/权重能否相加 | **绝不自动相加**；同一账号绑定第二份档案遵循 B1 冲突检测；已离项账号重入项时若原账号留有 `explicit` 规则则沿用账号规则并把新档案不同显式规则记入冲突（P1-13）。 | 杜绝重复发补贴或重复计权重。 |
| **B3** | 历史同笔交易归并重复身份 | 按原始分摊明细（`entries` / 旧 `splitAmong`）逐条计算整数分，再按有效经济身份 Key 累加归并。 | 历史经济责任不变且守恒。 |
| **B4** | 已离项或归档人员是否继续参与公款池 | 历史垫付/代收/单笔指定分摊永久保留；`source: 'default'` 者离项/归档后自动退出公款池；`source: 'explicit'` 且 `participates \|\| subsidyCents > 0` 者默认保留配置并挂醒目橙标「已离项/已归档 · 规则仍生效」+ 一键停用（待确认 #5）。 | 防止误删已约定补贴，同时避免默认成员离项继续分红。 |
| **B5** | 修改分账规则是否追溯历史 | 首版基于当前 `FinanceRuleSet` 动态重算全项目公款池；单文档 `revision` 支持乐观并发控制。 | 贴合活动筹备动态调整、收官统一总算账场景。 |
| **B6** | 全员不参与或资金不足缺口 | 允许保存；可分配公款池非零时记入带符号 `unallocatedCents`（`>0` 盈余、`<0` 亏损）；当 `unallocatedCents < 0` 时严格分离 `availablePoolCashCents`、`executablePayouts`、`unfundedPayables` 与 `fundingGapCents`（P0-09）。 | 绝不输出超出现金能力的虚假拨付指令。 |
| **B7** | 超限回退范围 | 包含全部 `participates === true` 的公款池参与者（含免亏与封顶者），按原始权重回退；`participates === false` 者始终不参与回退。 | 利益共同体共担极端尾部亏损，纯报销/领补贴协作者隔离。 |
| **B8** | 补贴超过公款池余额 | 仍优先全额划拨固定补贴 $S$，差额使 $R = C_{\text{pool}} - S < 0$ 进入亏损分配（若无人参与则进入 `unallocatedCents < 0` 与 `unfundedPayables`）。 | 刚性优先扣款语义严格一致。 |
| **B9** | 单笔交易 PATCH 与指定金额改总额 | 完整 PATCH 行为矩阵见 §3.1（旧 `splitAmong` 遇非均摊 `allocation` 返 409、新旧付款人冲突返 400、支出↔收入切换显式处理、指定金额改总额未同步提供匹配新明细返 400、缩放后总分数小于人数时禁用缩放，P1-11）；应用层对合并后完整对象做跨字段校验。 | 防止旧客户端静默丢改或篡改约定金额。 |
| **B10** | 权重精度、金额上限与全链路格式化 | 权重 4 位小数定点整数（`WEIGHT_SCALE = 10_000`，`1..10_000_000_000`）；金额/票价/补贴设合理上限（单笔上限 `¥100,000,000.00` 即 `10^10` 分，票数上限 `10^7`），累计用 `BigInt`，汇总超安全整数范围返 `422 finance_amount_overflow`；全链路（后端/前端/CSV）统一使用整数商余 `formatCents(cents)`，禁止 `(cents / 100).toFixed(2)`（P1-10）。 | 消灭大金额 `.toFixed(2)` 精度漂移与溢出。 |
| **B11** | 公款池门票资金结清展示 | 拆分为「成员间转账」「当前可执行公款拨付」「待筹资应付（资金缺口）」「需缴回项目公款」四区，仅全部为空且 `unallocatedCents === 0` 时展示「账目已平，无需转账」。 | 每一分资金来源与流向可落地执行。 |
| **B12** | `project:manage` 与 `finance:manage` 权限边界 | 见 P0-06：严格 `finance:manage` 独享规则、冲突、试算、**`perPerson`/`perUser`、转账建议、公款拨付建议与按人结算 CSV**；`project:manage` 无 `finance:manage` 时仅保留基础经营指标与账目/门票（待确认 #2）。 | 防止通过 `N_i - A_i + C_i + D_i` 反推敏感补贴与比例。 |
| **B13** | QQ 记账与 CSV 契约演进 | 显式登记 4 项 QQ 有意契约调整及对应单测/`qqHelp.ts` 同步清单；QQ 姓名匹配在「已绑定成员 + 未归档未绑定档案」**合并候选集**内统一判重；CSV 按人导出排除不参与公款池者的无关公款池交易（P1-14）。 | 消除跨类型重名误匹配与测试冲突。 |
| **B14** | 固定补贴与看板/风险口径 | 看板维持经营结余 `profitCents`；风险码保持既有 `finance:over_budget` 及触发条件 `totalIncome > 0 && expenseCents > totalIncome`（P2-03），绝不向公共风险与看板暴露补贴/权重/超限细节。 | 严守原风险触发口径与权限隔离。 |

### 1.5 待用户拍板项（收敛至 6 项关键业务决策，均附推荐默认）

> 本版已按评审意见将影响全站准入、资金归属与历史兼容的 6 项决策集中列出；**其中第 1 项涉及全站注册准入制度变更，须由用户明确拍板后再进入阶段一编码**，其余 5 项若无异议按推荐默认值实施。

| # | 决策项（关联编号） | 推荐默认方案 | 备选方案 |
|---|---|---|---|
| **1** | **免系统邀请码直注永久账号的签发资格（P0-03）** | **独立全局授权制**：仅超管，或经超管在「管理页」显式授予 `canIssueDirectRegisterInvite` 资格的账号/项目，可签发「免系统邀请码直注」链接（叠加账号/项目/全局日配额）；未获授权项目生成的专属链接仍可用于「已有账号登录自动绑定」或「填超管邀请码注册并自动绑定」。 | 允许全部正式活动主办签发免码直注链接，仅靠账号/项目/全局日配额与审计事后追责（接受全站转为链式熟人邀请制）。 |
| **2** | **`project:manage`（不含 `finance:manage`）的财务可见范围（P0-06 / B12）** | **防反推裁剪**：严格 `finance:manage`（预设「主办」与超管天然拥有）独享分账规则、`perPerson`/`perUser`、转账建议、公款拨付建议及按人结算 CSV；仅含 `project:manage` 者只见基础经营指标（门票/总收支/经营结余）、账目列表与门票维护。 | 将整个财务管理域（含账目列表与门票）一并收口为严格 `finance:manage`，完全取消 `project:manage` 在财务域的等价放行。 |
| **3** | **手动关联已有财务历史档案的复核策略（P1-03）** | **风险二次确认 + 审计留痕**：手动关联前检查目标档案是否关联历史交易或显式规则（仅返布尔与笔数，不向无财务权者泄金额/比例），若有则弹二次确认并记入操作日志与财务冲突提醒，支持管理员在发现误关联后联系 `finance:manage` 复核（首版提供受控「仅未产生新交易时由超管/主办解除误关联」或工单修正）。 | 对已有财务历史的档案，直接要求同时具备 `member:manage` 与 `finance:manage` 方可手动关联。 |
| **4** | **旧账公款亏损负数 1 分余分舍入方向（P1-08）** | **全站统一对称最大余数法**：新旧项目统一对亏损绝对值用最大余数法（与指定均摊方向一致，三人均摊 -100 分得 `-34/-33/-33`），并接受未定制规则旧项目在亏损除不尽时与旧 `Math.floor`（`-33/-33/-34`）存在 1 分排序差异。 | 当项目 `FinanceRuleSet` 尚未配置任何自定义规则（纯默认均摊）时，保留旧 `Math.floor` 负数舍入，确保既有项目逐分零变动；一旦启用自定义规则即切换对称最大余数法。 |
| **5** | **已离项/归档人员显式分账规则的默认态（B4 / P1-13）** | **保留显式契约 + 醒目告警**：`source: 'default'` 者离项/归档自动退出公款池；曾显式修改保存（`source: 'explicit'`）且有分账或补贴者保留生效并在规则页与结算页挂橙标「已离项/已归档 · 规则仍生效」+ 一键停用。 | 离项或归档瞬间自动暂停其公款池分账与固定补贴，需财务管理员到规则页手动重新启用。 |
| **6** | **无人担亏资金不足时多人应付的展示策略（P0-09）** | **不越权裁定清偿顺位**：当 `unallocatedCents < 0` 且可用公款 `T` 不足覆盖全部剩余应付时——若仅 1 名剩余债权人，给出 `executablePayout = min(T, 应付)` + `unfundedPayable = 缺口`；若有多名剩余债权人争抢不足资金，不替主办裁定谁优先领款，`executablePayouts = []`，集中展示可用公款 `T`、总应付、各人待筹资应付明细与净缺口，引导先配置亏损分担人。 | 多人争抢不足公款时，按各人应付金额比例用最大余数法暂分 `executablePayouts` 并加注「按应付比例暂分」。 |

### 1.6 两阶段分支拆解与共享契约

| 维度 | 阶段一：`feat/people-roster` | 阶段二：`feat/finance-sharing`（阶段一合入 `main` 后切出） |
|---|---|---|
| **核心交付** | 1. 统一「人员」花名册（合并 `MembersTab` + `ExternalMembersPanel`）；<br>2. `Membership`（`duty`、`dutyMergedFromIds`、`status`、`bindingOpId`、`defaultPoolParticipant`）+ `ExternalMember`（`roleName` 可空、内嵌邀请与 CAS 锁、角色权限快照）；<br>3. 全局免码签发资格控管 + `User.isTrial` / `Project.isTrial` 试用双向隔离 + 全链路防提权（含角色 CRUD 与 `visibility.roleNames`）；<br>4. 单人连录（记角色）+ 批量录入（`ExternalMemberBatchReceipt` 幂等 + 失败重试）；<br>5. 专属邀请生成/重发/撤销/脱敏预览/受控注册/老账号知情确认绑定/崩溃恢复清扫 + 旧 `ProjectInvite` 竞态修复；<br>6. 实物负责人混合身份 + 财务付款人/均摊/归并守恒/离项保留底座 + `File.purpose` 附件持久化鉴权 + `custom-tools/:toolId/launch` 补 `rejectApiKey`；<br>7. 演示站同标签页视角切换条、OpenAPI 与阶段一全量测试。 | 1. 项目级单文档 `FinanceRuleSet` 与 `/finance/rules`、`/finance/preview`（严格 `finance:manage`）；<br>2. 财务纯计算内核（定点权重、固定补贴、免亏、封顶水填充、超限回退、资金缺口分离、整数商余 `formatCents`）；<br>3. 单笔支出自定义分摊（`pool` / `equal` / `weighted` / `amount`）与 PATCH 完整矩阵；<br>4. 财务严格权限响应裁剪（防 `project:manage` 反推比例/补贴）；<br>5. 财务页二级视图「分账规则」、结算拆解公式、预警横幅与 `scope=settlement` CSV；<br>6. 花名册极简财务状态标记 + QQ 提示升级 + 需求池第 80 项清池 + 演示站/OpenAPI/大规模守恒测试。 |
| **跨阶段共享契约与降级边界（P1-12）** | 1. 交易响应引入 `schemaVersion: 2`、`payer: PersonRefView`、`allocation: TransactionAllocation \| null`；**重要降级规则**：仅当交易为「纯账号均摊（`equal` 且全 `kind==='user'`）」时将 `splitAmong` 投影为对应账号数组；对于 `pool` 投影为 `[]`；对于**含未绑定人员的均摊或阶段二 `weighted`/`amount`**，将 `splitAmong` 置为 `null`（或配合 `legacyCompatible: false` 标志），**绝不投影为空数组 `[]` 误导旧客户端/旧缓存将其当成公款池**；<br>2. 同步定义 PWA 更新检测与 `anon-mcp` 升级窗口（部署阶段一前须同步升级 `anon-mcp` 以识别 `allocation` 与 `PersonRef`）。 | 直接消费阶段一预埋的 `PersonRef`、`Transaction.allocation`、`Membership.defaultPoolParticipant` 与 `schemaVersion: 2`，无二次数据迁移。 |

---

## 二、数据模型设计

以下全部 Mongoose Schema 均遵循 `models.X ?? model(...)` 幂等注册、TypeScript strict 与 Mongoose 9 类型规范，显式初始化关键字段并规避已知 FerretDB 兼容雷区。

### 2.1 `User`（`backend/src/models/User.ts`）— 增量演进

```ts
export type AccountStatus = 'active' | 'pending_invite';
export type RegisteredVia = 'invite_code' | 'bootstrap' | 'personal_invite' | 'trial';

export interface IUser {
  // ...既有字段不变：email, name, passwordHash, isSuperAdmin, contacts, inviteCodeId, onboardedAt, qqOpenId, qqUnionOpenId, qqMemberIds
  /** 账号状态：普通/存量账号为 active；专属注册提交完成前为 pending_invite，全局围栏拦截一切使用 */
  accountStatus: AccountStatus;
  /** pending_invite 期间关联的 ExternalMember._id 与 bindingOpId，供精确清扫与前滚 */
  pendingInviteExternalId: Types.ObjectId | null;
  pendingBindingOpId: string | null;
  /** 显式持久化试用来源，彻底覆盖试用账号派生的新项目与种子中断残留（P0-04） */
  isTrial: boolean;
  /** 是否获超管授予「签发免系统邀请码直注链接」的全局资格（P0-03；超管默认享有） */
  canIssueDirectRegisterInvite: boolean;
  /** 注册来源审计（仅新注册写入；存量旧账号保持 undefined，读取归类为 'legacy'，不事后臆测） */
  registeredVia?: RegisteredVia;
  /** 通过专属邀请注册时的来源追踪 */
  invitedByUserId?: Types.ObjectId | null;
  invitedProjectId?: Types.ObjectId | null;
}
```

- Schema 字段默认值：
  - `accountStatus: { type: String, enum: ['active', 'pending_invite'], default: 'active', required: true }`
  - `pendingInviteExternalId: { type: Schema.Types.ObjectId, ref: 'ExternalMember', default: null }`
  - `pendingBindingOpId: { type: String, default: null }`
  - `isTrial: { type: Boolean, default: false, required: true }`
  - `canIssueDirectRegisterInvite: { type: Boolean, default: false, required: true }`
  - `registeredVia: { type: String, enum: ['invite_code', 'bootstrap', 'personal_invite', 'trial'] }`（**不设 default**，避免存量旧文档 `.lean()` 或 `save()` 被错误臆测为 `'invite_code'`）
  - `invitedByUserId` / `invitedProjectId`: `default: null`
- 新增普通索引：`schema.index({ accountStatus: 1, createdAt: 1 })`、`schema.index({ isTrial: 1 })`。
- **脱敏铁律**：`publicUser()` 仅增加可安全下发给本人的 `canIssueDirectRegisterInvite`（或保留在 `/api/me` 能力字段中），绝不向公开接口暴露 `publicUser()`。

### 2.2 `Membership`（`backend/src/models/Membership.ts`）— 增量演进

引入 `status` 与 `bindingOpId` 彻底消除老账号绑定中途失败残留权限（P0-02）。

```ts
export type MembershipStatus = 'active' | 'pending_bind';

export interface IMembership {
  projectId: Types.ObjectId;
  userId: Types.ObjectId;
  roleName: string;
  /** 活动级岗位分工（可在花名册直接编辑；允许主动清空） */
  duty: string;
  /** 已完成岗位合并的 ExternalMember._id 列表，防重试重复拼接与清空后回弹 */
  dutyMergedFromIds: Types.ObjectId[];
  /** 是否默认参与公款池（普通入项/存量为 true；由未绑定档案首绑创建时为 false，阶段二交由 FinanceRuleSet 接管） */
  defaultPoolParticipant: boolean;
  /** 成员资格状态：缺失视为 'active'（零迁移兼容）；绑定提交前新插入为 'pending_bind'，不授予任何访问权限 */
  status?: MembershipStatus;
  /** 仅 status === 'pending_bind' 时记录所属绑定操作 ID，供精确补偿删除 */
  bindingOpId?: string | null;
}
```

- 关键查询铁律（**全库所有读取 `Membership` 的位置必须遵守**）：
  - 活跃成员判定条件统一抽为常量 `ACTIVE_MEMBERSHIP_FILTER = { status: { $ne: 'pending_bind' } }`（在 MongoDB/FerretDB 中同时精准匹配 `status: 'active'` 与存量缺失 `status` 的旧文档！）。
  - `loadMembership`、`loadProjectPeople`、`routes/files.ts`、通知与所有路由权限查询一律附加 `ACTIVE_MEMBERSHIP_FILTER`。
- 既有复合唯一索引不变：`{ projectId: 1, userId: 1 }` (`unique: true`)。

### 2.3 `ExternalMember`（`backend/src/models/ExternalMember.ts`）— 角色、邀请快照与单文档 CAS 锁

```ts
export type ExternalBindingState = 'idle' | 'processing' | 'completed';

export interface IExternalMember {
  projectId: Types.ObjectId;
  name: string;
  /** 预录入角色名：允许建档时为空串 ''（兼容旧仅填姓名测试与受限 API Key，P1-04）；签发专属邀请前必填且合法 */
  roleName: string;
  duty: string;
  contacts: { platform: string; value: string }[];
  /** 资料版本号：每次编辑姓名/岗位/联系方式均 +1，供老账号确认联系方式导入时核对一致性（P1-02） */
  profileVersion: number;
  archivedAt: Date | null;
  linkedUserId: Types.ObjectId | null;
  linkedAt: Date | null;
  linkedBy: Types.ObjectId | null;
  createdBy: Types.ObjectId;

  // ---- 当前专属邀请状态（每人至多 1 条有效） ----
  inviteTokenHash: string | null;
  inviteGeneration: number;
  /** 签发时是否允许免系统邀请码直注（受 P0-03 全局授权控制） */
  inviteAllowDirectRegister: boolean;
  /** 签发时固化目标角色权限快照，消费时校验角色权限未扩大（P0-05） */
  inviteRolePermissionsSnapshot: string[];
  inviteExpiresAt: Date | null;
  inviteIssuedBy: Types.ObjectId | null;
  inviteIssuedAt: Date | null;
  inviteRevokedAt: Date | null;
  inviteConsumedAt: Date | null;

  // ---- 单文档原子绑定锁与恢复元数据（所有字段显式初始化，无缺失字段） ----
  bindingState: ExternalBindingState;
  bindingOpId: string | null;
  bindingKind: 'register' | 'accept_existing' | 'manual_link' | null;
  bindingStartedAt: Date | null;
  bindingPendingEmail: string | null;
  /** 目标绑定账号 ID（老账号/手动关联抢锁即写；新注册建 pending_invite User 后经 matchedCount===1 写回） */
  bindingTargetUserId: Types.ObjectId | null;
}
```

- 索引设计（全部普通索引，规避稀疏/部分唯一索引风险）：
  - `{ projectId: 1, createdAt: 1 }`
  - `{ projectId: 1, linkedUserId: 1 }`
  - `{ inviteTokenHash: 1 }`（非唯一普通索引，256-bit 随机 token + `inviteTokenHash !== null` 校验）
  - `{ bindingState: 1, bindingStartedAt: 1 }`（清扫器扫描全部三类入口超时 `processing` 锁）

### 2.4 `Project`、`ProjectInvite` 与 `ExternalMemberBatchReceipt`

1. **`Project`（增量字段）**：
   - `isTrial: { type: Boolean, default: false, required: true }`（试用种子写 `true`；新建项目继承 `req.user.isTrial === true`，P0-04）。
   - `allowDirectRegisterInvite: { type: Boolean, default: false, required: true }`（可选项目级超管授权开关，与 `User.canIssueDirectRegisterInvite` 并行校验，P0-03）。
   - 注意：**不再**在 `Project` 上新增 `financeRuleRevision`（由单文档 `FinanceRuleSet.revision` 自包含，P0-08）。
2. **`ProjectInvite`（兼容加固）**：
   - 新增 `rolePermissionsSnapshot: { type: [String], default: [] }`（消费时核验角色权限未较签发时扩大，旧邀请空数组跳过该步兼容）。
   - 索引：`{ token: 1 }` (`unique: true`)、`{ projectId: 1, expiresAt: 1 }`。
3. **`ExternalMemberBatchReceipt`（新增，P1-05 批量录入幂等持久化）**：
   ```ts
   export interface IExternalMemberBatchReceipt {
     projectId: Types.ObjectId;
     actorId: Types.ObjectId;
     idempotencyKey: string;
     /** 规范化请求体的 SHA-256 摘要，同 key 异摘要返回 409 idempotency_conflict */
     requestHash: string;
     status: 'processing' | 'completed';
     responseBody: {
       results: {
         rowIndex: number;
         status: 'created' | 'error';
         externalMember?: Record<string, unknown>;
         error?: { code: string; message: string };
       }[];
       summary: { total: number; created: number; failed: number };
     } | null;
     expiresAt: Date; // createdAt + 24h，由定时清扫器显式清理
   }
   ```
   - 索引：`{ projectId: 1, actorId: 1, idempotencyKey: 1 }`（三必填字段复合唯一索引）、`{ expiresAt: 1 }`。

### 2.5 `PhysicalItem`（`backend/src/models/PhysicalItem.ts`）— 混合负责人扩展

```ts
export interface IPhysicalItem {
  // ...既有字段不变
  responsibleId?: Types.ObjectId | null;
  responsibleExternalMemberId?: Types.ObjectId | null;
}
```

- 索引说明（P2-02 修正）：当前模型仅有 `{ projectId: 1, categoryId: 1 }` 与 `{ projectId: 1, status: 1 }`；本次**成对新增** `{ projectId: 1, responsibleId: 1 }` 与 `{ projectId: 1, responsibleExternalMemberId: 1 }`，支撑按绑定账号聚合筛选自身及关联档案历史物资。
- 写入不变量：两字段严格互斥（应用层写入前显式将另一字段置 `null`）；`createdBy` 与 `PhysicalItemLog.operatorId` 保持引用真实 `User`。

### 2.6 `File`（`backend/src/models/File.ts`）— 受保护附件持久化归属（P0-07）

```ts
export type FilePurpose = 'general' | 'finance_attachment' | 'material';

export interface IFile {
  projectId?: Types.ObjectId;
  filename: string;
  path: string;
  mime: string;
  size: number;
  uploadedBy: Types.ObjectId;
  /** 文件受保护用途：缺失视为 'general'；财务凭证固定为 'finance_attachment' */
  purpose?: FilePurpose;
  /** 归属业务实体 ID（如 Transaction._id）；finance_attachment 无主或实体已删时一律拒绝下载 */
  ownerEntityId?: Types.ObjectId | null;
  /** 标记待清理的孤儿/已删业务附件，供后台定时重试删除对象存储与文档 */
  pendingDeleteAt?: Date | null;
}
```

- 索引：`{ projectId: 1, purpose: 1, ownerEntityId: 1 }`、`{ pendingDeleteAt: 1 }`。
- 存量历史财务凭证迁移：启动一次性幂等回填扫描 `Transaction.find({ 'attachments.0': { $exists: true } })`，将对应 `File` 更新为 `purpose: 'finance_attachment', ownerEntityId: tx._id`。

### 2.7 `Transaction`（`backend/src/models/Transaction.ts`）— 阶段一底座 + 阶段二自定义分摊

```ts
export type PersonKind = 'user' | 'external';
export interface IPersonRef { kind: PersonKind; id: Types.ObjectId; }
export type AllocationMode = 'pool' | 'equal' | 'weighted' | 'amount';

export interface ISplitEntry {
  person: IPersonRef;
  /** mode === 'weighted' 时必填：正整数 1..10_000_000_000（4 位小数定点） */
  weightUnits?: number;
  /** mode === 'amount' 时必填：正整数分 >= 1，各条之和严格等于 amountCents（P2-05 统一） */
  amountCents?: number;
}

export interface ITransactionAllocation {
  mode: AllocationMode;
  entries: ISplitEntry[];
}

export interface ITransaction {
  projectId: Types.ObjectId;
  type: 'income' | 'expense';
  /** 单笔金额上限：1..10_000_000_000 分（¥100,000,000.00，P1-10） */
  amountCents: number;
  note: string;
  createdBy: Types.ObjectId;
  payerUserId?: Types.ObjectId | null;
  payerExternalMemberId?: Types.ObjectId | null;
  /** 仅 type === 'expense' 有效；type === 'income' 恒为 undefined */
  allocation?: ITransactionAllocation;
  /** 兼容旧字段：仅纯 user 的 equal 模式同步写入；其余情况按 P1-12 规则严禁误投影为空数组 */
  splitAmong: Types.ObjectId[];
  attachments: Types.ObjectId[];
}
```

- **应用层完整对象校验铁律（P1-11）**：由于 Mongoose update validators 无法可靠执行跨字段校验，所有创建与 `PATCH` 必须先在内存构造**合并后的完整交易对象**，统一调用 `validateNormalizedTransaction(doc)` 校验：① 付款人异或二选一；② `income` 无 `allocation`；③ `expense` 各模式规则与金额上限；④ 新/改选分摊人去重规则。通过后再调用 `tx.save()` 落库。

### 2.8 `FinanceRuleSet`（`backend/src/models/FinanceRuleSet.ts`）— 阶段二单文档集合（P0-08 架构简化）

取消逐人多文档 `FinanceRule`，每项目仅维护**单个** `FinanceRuleSet` 文档，使整表保存、账号绑定归并、冲突记录与逐项裁决全部具备单文档原子性：

```ts
export type LossMode = 'normal' | 'exempt' | 'capped';
export type RuleSource = 'default' | 'explicit';

export interface IFinanceRuleSnapshot {
  participates: boolean;
  weightUnits: number;      // 1..10_000_000_000
  lossMode: LossMode;
  lossCapCents: number | null; // capped 时 >= 0（上限 10_000_000_000 分），其余 null
  subsidyCents: number;     // >= 0（上限 10_000_000_000 分）
}

export interface IFinanceRuleEntry extends IFinanceRuleSnapshot {
  personKind: 'user' | 'external';
  personId: Types.ObjectId;
  /** 'default' 表示系统派生/首绑固化默认态；仅当管理员实质修改或显式确认后才升为 'explicit'（P1-13） */
  source: RuleSource;
  updatedAt: Date;
}

export interface IFinanceRuleConflict {
  /** 冲突唯一 ID，供逐项独立解决，互不覆盖（P1-13） */
  conflictId: string;
  targetUserId: Types.ObjectId;
  sourceExternalMemberId: Types.ObjectId;
  sourceName: string;
  snapshot: IFinanceRuleSnapshot;
  detectedAt: Date;
}

export interface IFinanceRuleSet {
  projectId: Types.ObjectId;
  /** 单文档乐观锁版本号，每次 PUT / 绑定迁移 / 冲突解决均原子递增 */
  revision: number;
  rules: IFinanceRuleEntry[];
  conflicts: IFinanceRuleConflict[];
  updatedBy: Types.ObjectId | null;
  updatedAt?: Date;
}
```

- **唯一索引**：`schema.index({ projectId: 1 }, { unique: true })`（单必填字段普通唯一索引）。
- **整表保存 `source` 精确判定规则（P1-13）**：
  - 客户端 `PUT /finance/rules` 提交全表时，服务端将每条输入与当前文档（或默认派生值）做规范化逐字段比对：
    - 字段值发生实质变化 → 写入并置 `source: 'explicit'`；
    - 字段值未变且旧条目已为 `'explicit'` → 保持 `'explicit'`；
    - 字段值未变且旧条目为 `'default'`（或尚无条目）→ **除非请求行显式携带 `pinExplicit: true`**，否则保持 `'default'`（不污染其他未修改成员的离项自动退出行为！）。
- **并发与容错**：
  - 管理员 `PUT`：`findOneAndUpdate({ projectId, revision: expectedRevision }, { $set: { rules, conflicts, updatedBy }, $inc: { revision: 1 } }, { returnDocument: 'after' })`；未命中返回 `409 rule_revision_conflict`（首次无文档时用 `create({ projectId, revision: 1, ... })` 并捕获 `E11000` 转 `409`）。
  - 绑定迁移（同账号并发绑多档案）：读-改-写 + `{ projectId, revision }` CAS，失败指数退避重试至多 5 次，绝不丢失任一冲突条目或覆盖前次归并结果（P1-13）。
  - 离项后重入项优先级（P1-13）：若离项账号重新加入活动，其原有 `FinanceRuleSet.rules` 中的 `source: 'explicit'` 记录优先保留；若是通过新预录入档案绑定入项且新档案也有不同的 `explicit` 规则，保留账号原规则并将新档案规则追加进 `conflicts[]` 供财务管理员裁决。

### 2.9 FerretDB v2 与 Mongoose 9 兼容守则及迁移/清扫策略

1. **锁文件对齐**：开发/验收前核对 `backend/node_modules/mongoose/package.json` 确为锁文件版本 **`9.13.4`**（及 `mongodb-memory-server@12.0.0`），严禁在旧版依赖下宣称通过。
2. **FerretDB 实证边界（P2-06）**：本方案主动规避已知 FerretDB 风险特性（不使用 `sparse` / `partialFilterExpression` 唯一索引、不使用 `$` 位置符与 `arrayFilters`、不依赖跨集合事务与 TTL 自动清理时效），但**不做「100% 兼容」空口断言**——每个阶段验收必须在目标容器环境中运行真实索引、空值查询与并发 CAS 测试，并记录实际运行的 FerretDB 镜像 tag 与 digest。
3. **Mongoose 9 与错误统一**：统一使用 `{ returnDocument: 'after' }`（接管锁需旧值时用 `{ returnDocument: 'before' }`）、`.lean()` 读取老文档缺省字段均用 `??` 兜底；`errorHandler.ts` 统一识别 Mongo/FerretDB `E11000` 转为 `409 conflict`。
4. **启动幂等迁移与定时清扫（10 分钟周期 + 启动即跑）**：
   - `migrateLinkedDuties()`：历史已关联未归档档案一次性幂等合并岗位并登记 `dutyMergedFromIds`。
   - `migrateFinanceFilePurposes()`：一次性扫描既有 `Transaction.attachments` 回填 `File.purpose = 'finance_attachment', ownerEntityId = tx._id`。
   - `sweepStaleBindings()`（P0-02）：① 扫描 `ExternalMember.find({ bindingState: 'processing', bindingStartedAt: { $lt: now - 60_000 } })`，按旧 `bindingOpId` 精准清理残留 `pending_invite` User 与 `pending_bind` Membership 后 CAS 复位锁；② 扫描超龄 `User(pending_invite)`，核查对应 `ExternalMember` 已 `completed` 且指向自己则前滚激活，否则清理；③ 清理 `ExternalMemberBatchReceipt(expiresAt < now)` 与 `File(pendingDeleteAt != null)` 孤儿对象。
   - **试用级联销毁扩展（P0-04）**：`deleteDemoData` 查出该试用会话 `userIds` 创建的**全部** `isTrial: true` 项目，级联删除含 `FinanceRuleSet`、`ExternalMemberBatchReceipt`、`File` 对象在内的全部关联数据。

---

## 三、API 契约与安全并发设计

### 3.1 端点全量清单

#### 部分 A：统一人员花名册、录入、防提权与专属邀请（阶段一）

| 方法与路径 | 鉴权与围栏 | 限流 / 配额 | 用途与核心契约 |
|---|---|---|---|
| `GET /api/projects/:id/people` | `authRequired` + `loadMembership`（仅活跃成员） | — | 返回统一花名册 `people: PersonRosterItem[]`、`counts` 与操作者可委派角色清单 `grantableRoles: string[]`。单次构造目录后按权限裁剪投影；非管理者/空 scope 密钥不展示离项人员邮箱与联系方式（P1-07）。 |
| `GET /api/projects/:id` | `authRequired` + `loadMembership` | — | 保留 `project`/`members`/`externalMembers`/`myRole`/`myPermissions` 兼容，新增 `people` 与 `grantableRoles`；内部单次调用 `loadProjectPeople`，**严格白名单序列化**不泄露邀请内部锁/哈希字段。 |
| `PATCH /api/projects/:id/members/:userId` | `member:manage` + P0-05 防提权 | — | 支持独立或同时更新 `roleName?` 与 `duty?`。无 `project:manage` 时校验原角色与目标角色均为权限子集且不越过 `visibility.roleNames`。 |
| `DELETE /api/projects/:id/members/:userId` | `member:manage` + P0-05 防提权 | — | 移出成员（不可移自己；无 `project:manage` 不可移当前角色高于自己者）。响应附 `hasFinanceHistory: boolean`。 |
| `POST /PATCH /DELETE /api/projects/:id/roles[/:roleName]` | `role:manage` + P0-05 防提权 | — | 无 `project:manage` 不可创建/修改超出自身权限集或改动高权角色；删除角色校验 `Membership`（含 `pending_bind`）、未归档未绑定 `ExternalMember` 与有效 `ProjectInvite`，占用返 `409 role_in_use`。 |
| `POST /api/projects/:id/external-members` | `member:manage` + P0-05 防提权 | — | 单人录入 `{ name, roleName?, duty?, contacts? }`。`roleName` 允许缺省/空串 `''`（P1-04 兼容旧测与受限 API Key）；非空时须合法且通过可委派校验。 |
| `POST /api/projects/:id/external-members/batch` | `member:manage` + P0-05 防提权 | 30 次/min/账号 | Body `{ idempotencyKey: string, items: [...] }`（1..100 行）。持久化 `ExternalMemberBatchReceipt`（P1-05）：同键同摘要重放、同键异摘要 `409 idempotency_conflict`；返回逐行 `{ rowIndex, status, externalMember?, error? }` 与 `summary`。 |
| `PATCH /api/projects/:id/external-members/:memberId` | `member:manage` + P0-05 防提权 | — | 禁改 `linkedUserId != null`（`409 member_already_linked`）；改姓名/岗位/联系方式递增 `profileVersion`；改 `roleName` 或 `archived: true` 原子作废有效专属邀请并返 `invitationRevoked: true`；恢复归档若原 `roleName` 已被删除则自动清空为 `''` 并返 `roleCleared: true`（P0-05）。 |
| `POST /api/projects/:id/external-members/:memberId/invitation` | `member:manage` + `rejectApiKey` + 非试用 + P0-05 防提权 | **账号级 30/日 + 项目级 100/日 + 单档案 10/15min**（P1-06） | 强校验 `member.roleName` 非空合法可委派（P1-04）；根据 P0-03 全局授权决定 `allowDirectRegister`（超管或获授权账号/项目为 `true`，否则仅允许已有账号绑定或配系统邀请码注册）；固化 `inviteRolePermissionsSnapshot`；一次性返回 `{ url: '/invite/person#<token>', token, expiresAt, generation, allowDirectRegister, highPrivilegeWarning }`。 |
| `DELETE /api/projects/:id/external-members/:memberId/invitation` | `member:manage` + `rejectApiKey` | — | 原子撤销有效专属邀请（要求 `bindingState === 'idle'`）。 |
| `GET /api/projects/:id/external-members/:memberId/link-check` | `member:manage` | — | **新增（P1-03）**：手动关联前轻量探测，仅返回 `{ hasFinanceHistory: boolean, txCount: number, hasExplicitFinanceRule: boolean }`（绝不泄金额/权重/补贴），驱动前端二次风险确认。 |
| `POST /api/projects/:id/external-members/:memberId/link` | `member:manage` + 非试用跨界校验 | — | Body `{ userId, confirmFinanceMerge?: boolean }`。若档案存在财务历史/显式规则且未传 `confirmFinanceMerge: true`，返回 `409 finance_merge_confirmation_required`；确认后经单文档 CAS 归并、不修改全局 `User.contacts`、写审计日志，阶段二触发 `FinanceRuleSet` 规则迁移/冲突记录。 |
| `PATCH /api/admin/users/:userId/direct-invite` | `requireSuperAdmin` + `rejectApiKey` | — | **新增（P0-03）**：超管授予/撤销指定正式账号的 `canIssueDirectRegisterInvite` 全局免码签发资格，或对单项目授权 `allowDirectRegisterInvite`。 |
| `POST /api/public/invites/preview` | **免登录公开**（`security: []`） | **30/min/IP + 20/min/tokenHash**（P1-06） | Body `{ token }`。返回严格脱敏白名单 `{ invite: { projectName, roleName, name, duty, expiresAt, allowDirectRegister, profileVersion } }`。失效/已用/撤销/角色权限扩大统一返 `410 invite_gone`。 |
| `POST /api/auth/register-with-invite` | **免登录公开**（`security: []`） | 50/15min/IP + 10/15min/tokenHash | Body `{ token, email, name, password, inviteCode? }`。若 `allowDirectRegister === true` 免系统邀请码；否则须提供有效超管 `inviteCode`（P0-03）。走 §3.4 原子状态机。 |
| `POST /api/invites/preview-personal-authenticated` | `authRequired` + `rejectApiKey` + 非试用跨界校验 | 30/min/user | **新增（P1-02）**：老账号登录后读取专属邀请详情与**预录入待导入联系方式预览**（含 `profileVersion`、`alreadyMember`、`currentRoleName`），供本人勾选确认是否合并至全局资料。 |
| `POST /api/invites/accept-personal` | `authRequired` + `rejectApiKey` + 非试用跨界校验 | 20/15min/user | Body `{ token, mergeContacts?: boolean, expectedProfileVersion?: number }`。若 `mergeContacts: true` 须校验 `profileVersion` 一致（不一致返 `409 profile_changed` 刷新重确认）；绑定提交完成后再尽力同步联系方式（失败返 `contactsSyncWarning: true` 不回滚绑定，P1-02）。 |
| `POST /api/invites/:token/accept` | `authRequired` + `rejectApiKey` + 非试用跨界校验 | 20/15min/user | **兼容加固（P0-02/P0-05）**：先单文档原子抢占 `ProjectInvite.acceptedBy`，校验角色权限快照未扩大，`$setOnInsert` 建 `Membership` 防降权，失败补偿 `$unset`。 |
| `POST /api/projects/:id/custom-tools/:toolId/launch` | `authRequired` + **`rejectApiKey`** + `loadMembership` | — | **安全补漏（P0-06）**：拒绝 API Key 调用工具启动令牌签发，阻断间接提权链。 |

#### 部分 A 延伸：实物、财务混合身份与附件鉴权（阶段一）

| 方法与路径 | 鉴权 | 核心变更 |
|---|---|---|
| `GET /api/projects/:id/physical/items` | `loadMembership` | **路径修正（P2-01）**：旧筛选参数 `?responsibleId=<userId>` 保持兼容，新增 `?responsibleKind=user\|external&responsibleTargetId=<id>`；按绑定账号筛选自动命中其关联档案历史物资；返回 `responsible: PersonRefView \| null`。 |
| `POST /PATCH /api/projects/:id/physical/items[/:itemId]` | `materials:manage` | 兼容旧 `responsibleId`，新增 `responsible: { kind, id } \| null`（同时提交冲突返 `400`）。 |
| `GET /POST /PATCH /DELETE /api/projects/:id/finance[/:txId]` | 财务分级（见 §3.3） | `schemaVersion: 2`；付款人兼容 `payerUserId` 与新 `payer: { kind, id }`；分摊兼容旧 `splitAmong` 与新 `allocation`（阶段一开放 `pool`/`equal`）；删账同步清理 `File` 与存储对象（P0-07）。 |
| `GET /api/files/:id` | `authRequired` + `rejectApiKey` | **P0-07 持久化鉴权**：先验活跃 `Membership`；若 `purpose === 'finance_attachment'`，要求 `ownerEntityId != null`、关联 `Transaction` 存在且调用者具严格 `finance:manage` 或为该现存交易 `createdBy`，否则拒绝下载。 |

#### Transaction `PATCH /:txId` 全场景行为矩阵（P1-11）

| 请求场景 | 服务端强制行为 |
|---|---|
| 同时提交 `payerUserId` 与 `payer` 且解析结果不一致 | `400 bad_request`（禁止静默覆盖） |
| 同时提交旧 `splitAmong` 与新 `allocation` | `400 bad_request` |
| 旧客户端仅提交 `splitAmong`，但原交易已是 `weighted` / `amount` 或含未绑定人员的 `equal` | **`409 legacy_allocation_incompatible`**（「该账目已使用新版分摊配置，请使用新版界面编辑」），严禁静默丢改 |
| 旧客户端提交 `splitAmong`（含重复 userId）且原交易为纯账号 `pool`/`equal` | 保持自动去重（兼容既有测试 `finance.test.ts:250`）并同步更新 `allocation` |
| 新客户端提交 `allocation.entries` 含重复有效经济身份 | `400 duplicate_split_person` |
| 支出切换为收入（`type: 'income'`） | 显式清空 `allocation = undefined`、`splitAmong = []` |
| 收入切换为支出（`type: 'expense'`） | 若未传 `allocation`/`splitAmong` 则默认设 `{ mode: 'pool', entries: [] }`；否则按新配置校验 |
| 历史已归并交易仅修改 `amount` 或 `note`（未重选分摊人，且模式为 `pool`/`equal`/`weighted`） | 保留原 `entries`（允许其中存在已归并为同一经济身份的旧条目）并按新总额重算 |
| `amount` 模式修改总额 `amount` 但未同步提供总额匹配的 `allocation` | `400 allocation_amount_mismatch`；前端缩放按钮在 `newAmountCents < entries.length` 时禁用缩放（因每人至少 1 分） |

#### 部分 B：财务分账规则与自定义分摊（阶段二）

| 方法与路径 | 鉴权与围栏 | 用途与核心契约 |
|---|---|---|
| `GET /api/projects/:id/finance/rules` | **`requireStrictPermission('finance:manage')`** | 返回单文档 `FinanceRuleSet` 投影：`{ revision, rules, conflicts, inactiveActiveCount }`（合并活跃成员与有历史交易/显式规则的离项/归档人）。 |
| `PUT /api/projects/:id/finance/rules` | **`requireStrictPermission('finance:manage')`** | Body `{ expectedRevision, rules: [...], resolveConflicts?: [{ conflictId, resolution: 'keep_user' \| 'use_external' \| 'manual' }] }`。单文档 CAS 原子更新并按差量精确判定 `source: 'default' \| 'explicit'`；版本冲突返 `409 rule_revision_conflict`。 |
| `POST /api/projects/:id/finance/preview` | **`requireStrictPermission('finance:manage')`** | Body `{ rules }`（不落库），纯内存返回 `{ current, preview, diffs }`。 |
| `GET /api/projects/:id/finance/export` | `scope=transactions`：财务管理；`scope=settlement`：**严格 `finance:manage`** | `scope=transactions`（默认）兼容 7 列 CSV 表头，按人筛选时排除不参与公款池者的无关公款池交易（P1-14）；`scope=settlement` 导出按人结算拆解表。 |

> **路由顺序与限流实测提醒**：`financeRouter` 中 `/rules`、`/preview`、`/ticket`、`/export` 均注册在 `/:txId` 之前；新增 `/api/public/invites` 同步写入 `app.ts` 与 `check-openapi-coverage.ts`。**反代 `trust proxy` 必验项（P1-06）**：容器化与 Cloudflare Worker → nginx → Express 多跳链路须实测 `req.ip` 为真实客户端 IP（避免多用户共享 nginx 代理 IP 配额），同时专属邀请关键端点均叠加不依赖 IP 的「账号级 + 项目级 + token 摘要级」限流/配额。

### 3.2 核心响应数据结构与严格脱敏白名单

```ts
export type PersonStatus = 'bound' | 'unbound' | 'pending' | 'archived' | 'left';

export interface PersonRosterItem {
  personKey: string; // 'u:<userId>' | 'e:<externalMemberId>'
  kind: 'user' | 'external';
  id: string;
  userId: string | null;
  externalMemberId: string | null;
  name: string;
  /** 仅已绑定成员对活动内成员展示；status === 'left' 时仅对 member:manage/finance:manage 展示，普通成员为 null（P1-07） */
  email: string | null;
  roleName: string; // 未设置预设角色时为 ''
  duty: string;
  /** status === 'left' 时仅管理者可见，普通成员返回 []（P1-07） */
  contacts: { platform: string; value: string }[];
  status: PersonStatus;
  linkedExternalCount: number;
  invitation: {
    generation: number;
    expiresAt: string;
    issuedAt: string;
    allowDirectRegister: boolean;
  } | null;
  /** 仅阶段二且操作者具备 finance:manage 或 member:manage 时返回；绝不包含任何数值 */
  financeBadge?: 'pool' | 'excluded' | 'subsidy_only' | 'conflict';
}

// POST /api/public/invites/preview 严格白名单（绝不含 email/contacts/projectId/inviter/members/finance）
export interface PublicPersonalInvitePreview {
  invite: {
    projectName: string;
    roleName: string;
    name: string;
    duty: string;
    expiresAt: string;
    allowDirectRegister: boolean;
    profileVersion: number;
  };
}
```

### 3.3 权限矩阵与安全围栏（含 P0-03/04/05/06/07）

| 能力 / 资源 | 普通成员 | `member:manage` | `finance:add` | `project:manage`（不含 `finance:manage`） | 严格 `finance:manage`（含主办/超管） | API 密钥（`anonk_`） | 未登录受邀者 |
|---|---|---|---|---|---|---|---|
| 花名册（在列人员） | ✅ | ✅ | ✅ | ✅ | ✅ | 绑项目即可读 | ❌ |
| 离项人员邮箱/联系方式 | ❌（脱敏） | ✅ | ❌ | ✅ | ✅ | 须含管理 scope | ❌ |
| 花名册极简财务标记（无数字） | ❌ | ✅ | ❌ | ❌ | ✅ | 须含 `member:manage` 或 `finance:manage` | ❌ |
| 录入/批量/编辑/归档/手动关联 | ❌ | ✅（防提权） | ❌ | ✅ | ❌ | 须含 `member:manage` | ❌ |
| 签发普通专属邀请（仅老账号/配码） | ❌ | ✅（非试用+防提权） | ❌ | ✅（非试用） | ❌ | **❌（`rejectApiKey`）** | ❌ |
| 签发**免码直注**专属邀请（P0-03） | ❌ | 仅获超管授权 | ❌ | 仅获超管授权 | 超管恒有 | **❌（`rejectApiKey`）** | ❌ |
| 记账与管理本人创建账目 | ❌ | ❌ | ✅ | ✅ | ✅ | 须含 `finance:add` | ❌ |
| 全部账目列表、门票、基础经营指标 | ❌ | ❌ | ❌ | ✅（待确认 #2） | ✅ | 须含 `finance:manage` | ❌ |
| **分账规则、试算、逐人净额 `perPerson`/`perUser`、转账/拨付建议、按人结算 CSV（P0-06）** | ❌ | ❌ | ❌ | **❌（防反推裁剪）** | **✅** | **须显式含 `finance:manage`** | ❌ |
| 财务凭证附件下载（`GET /api/files/:id`，P0-07） | 仅现存本人创建且在项 | 同左 | 同左 | 仅现存本人创建（待确认 #2） | ✅（须关联现存交易） | ❌（`/api/files` 整体拒 Key） | ❌ |
| 启动带 Token 自定义工具（P0-06） | ✅（本人登录态） | ✅ | ✅ | ✅ | ✅ | **❌（新增 `rejectApiKey`）** | ❌ |

> **`pending_invite` 账号全局围栏清单（P0-02）**：以下 7 处均强制校验 `(user.accountStatus ?? 'active') === 'active'`，否则拒绝服务：
> 1. `POST /api/auth/login`（返回 `401 bad_credentials`）
> 2. `POST /api/auth/refresh`（返回 `401 invalid_refresh`）
> 3. `middleware/auth.ts` `authRequired` JWT 分支（返回 `401 unauthorized`）
> 4. `middleware/auth.ts` `authRequired` `anonk_` API Key 分支（返回 `401 unauthorized`）
> 5. `routes/open.ts` `POST /exchange`（tool-launch 兑换，返回 `401 unauthorized`）
> 6. `services/qqContext.ts` QQ 稳定身份与昵称解析（跳过非 active 用户）
> 7. 所有用户候选查询（`POST /invites` 目标用户检查、`loadProjectPeople` 等）

### 3.4 统一可恢复单文档原子绑定状态机（修正 P0-01 与 P0-02）

三种入口（`register` / `accept_existing` / `manual_link`）统一复用一套强校验 CAS 状态机：

```mermaid
stateDiagram-v2
    [*] --> Idle: 未绑定 / 待加入 (bindingState=idle)
    Idle --> Processing: 原子 CAS 抢锁 (returnDocument:'before' 取旧 opId)
    Processing --> Processing: 写前校验 matchedCount===1 (建 pending_invite User / pending_bind Membership)
    Processing --> Committed: 提交点 CAS (校验 _id+projectId+processing+opId+targetUserId+generation)
    Committed --> Completed: 激活 User(active) & Membership(active) -> 尽力同步联系方式 -> 签发会话
    Processing --> RollbackCheck: 任一步异常或超时 -> 重读持久化 ExternalMember
    RollbackCheck --> Completed: 已提交且指向本账号 -> 前滚激活
    RollbackCheck --> Idle: 未提交 -> 按本 opId 精准删除 pending_invite User & pending_bind Membership -> CAS 释放回 idle
```

#### 关键防线代码级规范（禁止省略任何校验）

1. **原子抢锁与安全接管（P0-01）**：
   - 使用 `ExternalMember.findOneAndUpdate(claimFilter, claimUpdate, { returnDocument: 'before' })` 一次原子完成抢占并取回抢占前的真实旧文档 `prev`！
   - 若 `prev === null` → 重读返回 `409 invite_in_progress` 或 `410 invite_gone`。
   - 若 `prev.bindingState === 'processing'`（说明本次原子接管了一个超时 `> 30s` 的旧锁）：仅使用刚刚原子取回的 **`prev.bindingOpId` 与 `prev.bindingTargetUserId`**（绝不使用预检阶段读取的旧值！）精准清理旧操作遗留的 `User({ _id: prev.bindingTargetUserId, accountStatus: 'pending_invite', pendingBindingOpId: prev.bindingOpId })` 与 `Membership({ projectId, status: 'pending_bind', bindingOpId: prev.bindingOpId })`。
2. **持锁写操作均验 `matchedCount === 1`（P0-01）**：
   - `register` 建完 `User(accountStatus: 'pending_invite', pendingBindingOpId: opId)` 后，回写 `bindingTargetUserId`：
     ```ts
     const r = await ExternalMember.updateOne(
       { _id: ext._id, projectId: ext.projectId, bindingState: 'processing', bindingOpId: opId },
       { $set: { bindingTargetUserId: user._id } },
     );
     if (r.matchedCount !== 1) throw new BindingLostError();
     ```
   - 新建 `Membership` 时（无论 `register` 还是尚未入项的 `accept_existing`），均以 `{ status: 'pending_bind', bindingOpId: opId, roleName, duty, dutyMergedFromIds: [ext._id], defaultPoolParticipant: false }` 插入（若老账号已有活跃 `Membership` 则**不修改 `status` 与 `roleName`**，仅在提交完成后再幂等追加岗位，彻底杜绝 P0-02 中途失败残留权限！）。
3. **严格提交点（Commit Point）与不确定性重读（P0-01）**：
   - 提交更新条件**必须**全部满足：
     ```ts
     const commitRes = await ExternalMember.updateOne(
       {
         _id: ext._id,
         projectId: ext.projectId,
         bindingState: 'processing',
         bindingOpId: opId,
         bindingTargetUserId: targetUserId,
         inviteGeneration: prev.inviteGeneration, // manual_link 则校验 archivedAt/linkedUserId
       },
       {
         $set: {
           linkedUserId: targetUserId,
           linkedAt: now,
           linkedBy: actorUserId,
           bindingState: 'completed',
           inviteTokenHash: null,
           inviteConsumedAt: now,
         },
       },
     );
     if (commitRes.matchedCount !== 1) throw new BindingLostError();
     ```
   - 若提交调用因网络/超时抛出未知异常（不确定 DB 是否已落盘），进入 `catch` 时**严禁直接回滚**，必须先执行重读：
     ```ts
     const latest = await ExternalMember.findById(ext._id).lean();
     if (latest?.bindingState === 'completed' && String(latest.linkedUserId) === String(targetUserId) && latest.bindingOpId === opId) {
       // DB 已提交指向自己 → 前滚激活！
       await finalizeActivation(ext, targetUserId, opId);
       return buildSuccessResponse(...);
     }
     // 确认未提交指向自己 → 安全回滚属于本 opId 的暂态产物
     await compensateOperation(ext._id, ext.projectId, targetUserId, opId);
     ```
4. **激活前二次确认 + 提交后后置副作用（P0-01 / P0-02 / P1-02）**：
   - 仅在 `commitRes.matchedCount === 1`（或重读确认已提交指向自己）后，才激活 `User(accountStatus = 'active', pendingBindingOpId = null)` 与 `Membership(status = 'active', bindingOpId = null)`，并为老账号已有 `Membership` 执行幂等岗位合并及阶段二 `FinanceRuleSet` CAS 归并。
   - 老账号勾选的全局 `User.contacts` 合并放在**激活成功之后**作为尽力同步（best-effort）：同步失败返回 `contactsSyncWarning: true`，绝不回滚已完成的身份绑定。

---

## 四、财务结算纯计算内核规范

纯计算模块位于 `backend/src/services/financeKernel.ts`（零 DB/Express 依赖；演示站 `frontend/src/demo/financeKernel.ts` 源码级同源并由同一份黄金向量验证逐分一致）。

### 4.1 经济身份规范化、前置断言与精度格式化

1. **统一经济键与永久归并**：`u:${userId}` / `e:${externalMemberId}`；只要 `ExternalMember.linkedUserId !== null`，财务层**永久**解析为 `u:${linkedUserId}`（即使已离项）。
2. **确定性排序 `comparePersonKey`**：`kind === 'user'` 在 `kind === 'external'` 之前；同类内部按 `id.localeCompare` 升序。
3. **纯函数入口前置校验（P1-09）**：内核入口 `computeFinanceSummary(input)` 与底层 `distributeLoss` 均显式执行断言：
   - 人员目录经济键 `personKey` 全局唯一（重复直接抛 `InvariantError`）；
   - 仅筛选 `participates === true && weightUnits > 0n` 进入公款池分配集合 $\mathcal{P}$（若存在 `participates === true && weightUnits <= 0n` 拒绝输入抛错）；
   - 所有 `subsidyCents >= 0n`、`lossCapCents === null || lossCapCents >= 0n`、`amountCents >= 1n`。
4. **金额精度上限与全链路整数商余格式化（P1-10）**：
   - 单笔交易金额、门票单价、单人固定补贴、亏损上限统一上限 `MAX_ITEM_CENTS = 10_000_000_000n`（`¥100,000,000.00`）；单票种数量上限 `10_000_000`。
   - 内核全部累计使用 `BigInt`；最终输出若任意汇总值超出 JavaScript 安全整数范围（`|v| > BigInt(Number.MAX_SAFE_INTEGER)`），API 返回 `422 finance_amount_overflow`（「账目累计金额超出计算上限，请核对异常大额记录」）。
   - **禁止 `(cents / 100).toFixed(2)`**：后端 CSV、前端组件与演示站全部统一复用整数商余格式化函数：
     ```ts
     export function formatCents(cents: number | bigint): string {
       const v = typeof cents === 'bigint' ? cents : BigInt(Math.trunc(cents));
       const neg = v < 0n;
       const abs = neg ? -v : v;
       const yuan = abs / 100n;
       const fen = (abs % 100n).toString().padStart(2, '0');
       return `${neg ? '−' : ''}${yuan.toString()}.${fen}`;
     }
     ```
     （CSV 数值列使用 ASCII 减号 `-`，UI 展示使用标准排版减号 `−`。）

### 4.2 定点权重与精确数学公式

- `WEIGHT_SCALE = 10_000n`（4 位小数定点整数，输入正则 `/^\d{1,7}(?:\.\d{1,4})?$/`，范围 `1..10_000_000_000`）。
- 设门票总收入 $T \ge 0$、记账收入 $I = \sum C_i \ge 0$、公款支出 $E_c \ge 0$、指定分摊支出 $E_s = \sum D_i \ge 0$、总支出 $E = E_c + E_s = \sum A_i$、固定补贴总额 $S = \sum S_i \ge 0$：
  - **原始经营结余（看板与 `finance:over_budget` 风险同口径）**：$P = T + I - E_c - E_s$
  - **补贴前公款池**：$C_{\text{pool}} = T + I - E_c$
  - **补贴后可分配盈亏**：$R = C_{\text{pool}} - S = T + I - E_c - S$
- **带符号未分配余额 `unallocatedCents` ($U$) 契约（P1-09）**：
  - `U > 0`：公款池存在未分配盈余（因无人参与公款池）；
  - `U < 0`：公款池存在未分配亏损（因无人参与公款池；注意调研原型中用正数表示未承担亏损，转换为本契约时取相反数 `U = -unassignedLoss`）；
  - `U === 0`：可分配盈亏已全部落到具体参与者。
- 每人净额与全盘守恒铁律：
  $$N_i = A_i - C_i - D_i + S_i + G_i - L_i - F_i \qquad \Longrightarrow \qquad \boxed{\sum_i N_i + U = T}$$

### 4.3 可执行公款拨付与资金缺口分离（修正 P0-09）

贪心撮合债务人（$N_i < 0$）向债权人（$N_i > 0$）的成员间转账 `settlement` 后，设剩余债权人合计 $R_+ \ge 0$、剩余债务人合计 $R_- \ge 0$（至多一侧非零，且 $R_+ - R_- = T - U$）：

1. **项目公款当前可用现金**：`availablePoolCashCents = T`（门票收入由项目公款账户持有；成员代收现金 $I$ 均已通过成员间转账抵消）。
2. **情况 A（$R_+ = 0, R_- = 0$）**：成员间转账已覆盖全部个人净额；`executablePayouts = []`、`unfundedPayables = []`、`poolCollections = []`、`fundingGapCents = 0`（若 $T > 0$ 则必有 $U = T$，提示公款池留存未分配盈余 $T$）。
3. **情况 B（$R_- > 0$，必有 $U = T + R_- > T$）**：债务人需向项目公款账户缴回总额 $R_-$（`poolCollections`），`executablePayouts = []`、`unfundedPayables = []`、`fundingGapCents = 0`，缴回后项目公款账户总留存未分配盈余 $U$。
4. **情况 C（$R_+ > 0$，即项目公款需向剩余债权人付款总额 $R_+ = T - U$）**：
   - **子态 C1（资金充足，$R_+ \le T$，等价于 $U \ge 0$）**：全部剩余债权人可直接由项目公款支付，`executablePayouts = remainingCreditors`、`unfundedPayables = []`、`fundingGapCents = 0`（若 $U > 0$，公款支付后仍留存未分配盈余 $U$）。
   - **子态 C2（资金不足，$R_+ > T$，等价于 $U < 0$，净资金缺口 `fundingGapCents = R_+ - T = -U`）**：
     - 若仅 1 名剩余债权人且 $T > 0$：`executablePayouts = [{ person, amountCents: T }]`，`unfundedPayables = [{ person, amountCents: R_+ - T }]`；
     - 若 $T === 0$，或存在多名剩余债权人争抢不足公款（默认策略，见待确认 #6）：`executablePayouts = []`，全部剩余债权人列入 `unfundedPayables`（标明当前可用公款 `T` 与净缺口 `R_+ - T`，绝不越权裁定垫付报销与补贴的清偿顺位，亦绝不生成超出 $T$ 的拨付指令）。

**强制不变量（单测必断言）**：
1. $\sum_i N_i + U === T$。
2. $\forall i:\; S_i \ge 0,\; G_i \ge 0,\; L_i \ge 0,\; F_i \ge 0$；$\forall i \in \mathcal{P}:\; L_i \le \text{cap}_i$；$\forall i \notin \mathcal{P}:\; G_i = L_i = F_i = 0$。
3. 仅当 $\sum_{i \in \mathcal{P}} \text{cap}_i < K$ 时 $\sum F_i > 0$。
4. **资金可执行铁律（P0-09）**：$\sum \text{executablePayouts} \le \text{availablePoolCashCents} = T$，且 $\sum \text{executablePayouts} + \sum \text{unfundedPayables} === R_+$。

### 4.4 核心纯函数伪代码（含入口断言与永不越顶证明）

```ts
function allocateLargestRemainder(
  totalCents: bigint,
  items: { key: string; weight: bigint; tieOrder: number }[],
): Map<string, bigint> {
  if (totalCents < 0n) throw new Error('totalCents must be non-negative');
  const out = new Map<string, bigint>();
  if (totalCents === 0n || items.length === 0) return out;
  for (const x of items) {
    if (x.weight <= 0n) throw new Error('weight must be positive');
  }
  const sumW = items.reduce((s, x) => s + x.weight, 0n);

  const rows = items.map((x) => {
    const num = totalCents * x.weight;
    return { key: x.key, tieOrder: x.tieOrder, base: num / sumW, rem: num % sumW };
  });

  let distributed = 0n;
  for (const r of rows) distributed += r.base;
  const leftover = Number(totalCents - distributed);

  rows.sort((a, b) => (a.rem === b.rem ? a.tieOrder - b.tieOrder : b.rem > a.rem ? 1 : -1));
  for (let i = 0; i < rows.length; i += 1) {
    const share = rows[i].base + (i < leftover ? 1n : 0n);
    // 累加而非覆盖，保证历史同笔交易归并后重复经济键严格守恒
    out.set(rows[i].key, (out.get(rows[i].key) ?? 0n) + share);
  }
  return out;
}

function distributeLoss(
  lossCents: bigint,
  rawParticipants: { key: string; weight: bigint; cap: bigint | null; tieOrder: number }[],
): { normal: Map<string, bigint>; fallback: Map<string, bigint>; unallocated: bigint } {
  if (lossCents < 0n) throw new Error('lossCents must be non-negative');
  const seen = new Set<string>();
  for (const p of rawParticipants) {
    if (seen.has(p.key)) throw new Error('duplicate personKey');
    seen.add(p.key);
    if (p.weight <= 0n) throw new Error('participant weight must be positive');
    if (p.cap !== null && p.cap < 0n) throw new Error('lossCap must be non-negative');
  }
  const normal = new Map<string, bigint>();
  const fallback = new Map<string, bigint>();
  if (lossCents === 0n) return { normal, fallback, unallocated: 0n };
  if (rawParticipants.length === 0) return { normal, fallback, unallocated: -lossCents };

  let rem = lossCents;
  let active = rawParticipants.filter((p) => p.cap === null || p.cap > 0n);

  while (rem > 0n && active.length > 0) {
    const sumW = active.reduce((s, p) => s + p.weight, 0n);
    // 使用 >= 精确交叉乘法：退出时任意剩余者均满足 rem * w <= cap * sumW - 1，
    // 故 base = floor(rem * w / sumW) <= cap - 1，最大余数 +1 后永不越顶！
    const cappedNow = active.filter((p) => p.cap !== null && rem * p.weight >= p.cap * sumW);
    if (cappedNow.length === 0) break;
    for (const p of cappedNow) {
      normal.set(p.key, p.cap!);
      rem -= p.cap!;
    }
    const hit = new Set(cappedNow.map((p) => p.key));
    active = active.filter((p) => !hit.has(p.key));
  }

  if (rem > 0n && active.length > 0) {
    for (const [k, v] of allocateLargestRemainder(rem, active)) normal.set(k, (normal.get(k) ?? 0n) + v);
    rem = 0n;
  }
  if (rem > 0n) {
    for (const [k, v] of allocateLargestRemainder(rem, rawParticipants)) fallback.set(k, v);
    rem = 0n;
  }
  return { normal, fallback, unallocated: 0n };
}
```

> **旧账负数余分说明（P1-08）**：默认规则下三人均摊 -100 分（A 垫付 100 分），旧 `Math.floor` 输出 `A:+67 / B:-33 / C:-34`，对称最大余数法输出 `A:+66 / B:-33 / C:-33`（与指定三人均摊一致）。本方案默认全站统一对称最大余数法，并将是否保留旧纯均摊项目 `Math.floor` 舍入方向列为待确认 #4。

### 4.5 黄金数值算例验证表（含 P0-09 三组新增资金缺口算例）

| 算例 | 输入条件（单位：元） | 净额与拆解 | 转账 / 可执行拨付 / 待筹资应付 | 守恒与资金约束 |
|---|---|---|---|---|
| **#1 补贴由盈转亏** | 门票 100；A/B 参与权重 1:1 正常，C 不参与补贴 160 | A `-30`，B `-30`，C `+160`，`U=0` | 转账 A→C `30`、B→C `30`；可执行拨付 公款→C `100`；缺口 `0` | $\sum N = 100 = T$，拨付 `100 <= 100` ✅ |
| **#2 免亏+封顶未回退** | 门票 0；A 垫公款 100；权重 1:2:1，A 免亏、B 上限 30、C 正常 | A `+100`，B `-30`，C `-70`，`U=0` | 转账 C→A `70`、B→A `30`；拨付 `0`；缺口 `0` | $\sum N = 0 = T$ ✅ |
| **#3 封顶耗尽超限回退** | 门票 0；A 垫公款 100；权重 1:2:1，A 免亏、B 上限 30、C 上限 40 | 正常 A:0/B:30/C:40；回退 30→A:7.5/B:15/C:7.5；净额 A `+92.5`，B `-45`，C `-47.5` | 转账 C→A `47.5`、B→A `45`；`fallbackLoss=30` | $\sum N = 0 = T$ ✅ |
| **#4 历史双身份归并** | 门票 0；A 垫 1.00，原均摊 `[X, B, A]`，随后 X 绑 B | 原始 X=0.34, B=0.33, A=0.33 → 归并 B=0.67, A=0.33；净额 A `+0.67`, B `-0.67` | 转账 B→A `0.67` | $\sum N = 0 = T$ ✅ |
| **#5 全员不参与有盈余** | 门票 200；A（不参与）垫公款 50 | A `+50`，`U=+150` | 可执行拨付 公款→A `50`；公款留存未分配盈余 `150` | $50 + 150 = 200 = T$，拨付 `50 <= 200` ✅ |
| **#6（P0-09）无门票亏损** | 门票 0；A（不参与）垫公款 100；参与者 0 人 | A `+100`，`U=-100` | `availablePoolCash=0`；**`executablePayouts=[]`**；`unfundedPayables=[A:100]`；`fundingGap=100` | $100 + (-100) = 0 = T$，拨付 `0 <= 0` ✅ |
| **#7（P0-09）补贴超额** | 门票 100；A（不参与，补贴 150）；参与者 0 人 | A `+150`，`U=-50` | `availablePoolCash=100`；单债权人：`executablePayouts=[公款→A:100]`；`unfundedPayables=[A:50]`；`fundingGap=50` | $150 + (-50) = 100 = T$，拨付 `100 <= 100` ✅ |
| **#8（P0-09）部分门票不足（多人）** | 门票 100；A 垫公款 80，B（不参与）补贴 70；参与者 0 人 | A `+80`，B `+70`（应付 150），`U=-50` | `availablePoolCash=100 < 150`；多债权人默认不裁顺位：`executablePayouts=[]`，`unfundedPayables=[A:80, B:70]`，`fundingGap=50` | $80 + 70 + (-50) = 100 = T$，拨付 `0 <= 100` ✅ |

### 4.6 关联模块联动与有意契约变更登记（P1-14 / P2-03）

1. **CSV 导出**：
   - 自由文本列（姓名/备注/分摊明细）前置单引号 `'` 防公式注入（`^[=+\-@\t\r]`）；金额列使用 `formatCents`（ASCII `-`）不加前缀。
   - `scope=transactions`（默认）：保留 7 列兼容表头；按人筛选时**先检查目标是否参与公款池**——不参与公款池者**不再**把无关公款池交易导出为其相关账目（仅导出其为付款人、单笔分摊人或实际参与公款池时的交易，P1-14）；且不凭旧 `splitAmong.length === 0` 判断公款池，一律按规范化 `allocation.mode === 'pool'` 判断。
   - `scope=settlement`（阶段二，严格 `finance:manage`）：12 列按人结算拆解表 + 末尾公款池/缺口/未分配汇总行。
2. **看板与风险（P2-03 修正）**：
   - 看板继续使用经营结余 `profitCents = T + I - E_c - E_s`，不暴露补贴或分账配置。
   - 风险引擎保持既有风险码 **`finance:over_budget`** 及触发条件 **`totalIncome > 0 && expenseCents > totalIncome`**（保持零收入筹备期不误报超支的原语义），不向风险描述或群通知写入分账规则细节。
3. **QQ 记账 4 项有意契约变更登记（P1-14）**：
   - **变更 1（重名/未识别对象）**：在「已绑定成员 + 未归档未绑定档案」**合并候选集**内统一判重（杜绝跨类型重名误配）；若平摊对象存在重名或未识别，回复候选说明引导网页端操作，**不再**静默退回全员（须同步更新 `tests/qq-materials-finance.test.ts:221-269`）。
   - **变更 2（预览文案）**：公款池记账预览由「全员」更新为「计入活动公款池（按分账规则结算）」（同步更新 `qq-materials-finance.test.ts:318-325` 与 `services/qqHelp.ts`）。
   - **变更 3（收入清空分摊）**：收入账目不再保存 `splitAmong`（同步更新 `qq-materials-finance.test.ts:335-339`）。
   - **变更 4（AI 不等额拒绝降级）**：`parseFinance` 增 `unsupportedCustomSplit: boolean` 字段（同步更新 `tests/ai-intake.test.ts:102-112`），识别到按比例/不等金额时明确引导网页端，禁止降级为公款池。

---

## 五、交互流程与全量文案表

### 5.1 人员管理交互流程（部分 A）

1. **统一「人员」花名册（`MembersTab.tsx` 重构，移除 `ExternalMembersPanel.tsx`）**：
   - 导航标签改为「人员」（保留路由 `?tab=members`）。
   - 页头：主按钮「录入人员」、次按钮「批量录入」、`⋯` 菜单内收口「通用邀请链接」。
   - 搜索框 + 5 态筛选胶囊：`全部`（在列：已绑定 + 未绑定 + 待加入）、`已绑定`、`未绑定`、`待加入`、`已归档`（含已归档档案与有历史来源的已离项人员）。
   - 单人录入 `FormOverlay`：姓名（自动聚焦）→ 角色（默认预选「当前操作者权限子集内权限最少的角色」，并记住同账号同项目上次所选；允许留空「暂不指定」，P1-04）→ 岗位（附公开展示隐私提醒）→ 动态联系方式；双按钮「保存」与「保存并继续添加」。
   - 批量录入 `FormOverlay (size="wide")`：粘贴模式（Excel/飞书 Ctrl+V，自动识别表头）与逐行表格模式切换，客户端标红错误与标黄同名提醒；带 `idempotencyKey` 提交，部分失败原地保留失败行并支持「重试失败行」。
   - 手动关联兜底：点击「手动关联账号」先调 `link-check`，若返回 `hasFinanceHistory || hasExplicitFinanceRule`（不泄金额），弹层展示醒目风险确认复选框「我已知晓：该档案名下有 N 笔历史收支（或已配分账规则），关联后将永久归并至目标账号」（P1-03）。
2. **专属邀请签发与公开落地页（`/invite/person#<token>`）**：
   - 签发前若档案 `roleName` 为空，弹窗先引导选择允许委派的角色；若角色含管理权限，默认选 24h 并展示高权限私发警示；若当前项目/账号未获超管免码直注授权（P0-03），弹窗清晰标注「该链接支持已有账号登录绑定，或受邀人凭超管系统邀请码注册绑定」。生成后一次性展示链接与「复制链接」「复制邀请文案」（附提醒「建议通过私聊发送完整链接，若聊天软件截断 `#` 后内容，受邀人可复制整段粘贴至邀请页恢复」）。
   - 落地页读取 `location.hash` 后**立即调用 `history.replaceState(null, '', '/invite/person')` 清理地址栏**，将 token 仅保留在当前 React 内存态（P1-01）；若打开时无 hash（如被 IM 截断或刷新丢失），展示「链接不完整？请粘贴收到的完整邀请链接或口令」恢复输入框。
   - **未登录态**：若 `allowDirectRegister === true`，默认聚焦「注册新账号并加入」（免系统邀请码，昵称预填预录入姓名可改），次标签「已有账号登录并绑定」；若 `allowDirectRegister === false`，注册标签保留「系统邀请码」输入框（并仍支持次标签已有账号登录绑定）。
   - **已登录正式账号态（P1-02 知情确认）**：登录后调用 `preview-personal-authenticated` 展示当前账号信息 + 若档案含预录入联系方式，以勾选框清单展示待导入条目（默认勾选「同步导入以上联系方式至我的个人资料，不覆盖已有项」），用户确认后提交 `accept-personal`（携带 `profileVersion`）；若同步失败不阻断入项，toast 提示可到个人中心手动补填。
   - **已登录试用账号态**：展示 `warning-soft` 提示「当前为试用账号，不能绑定正式活动档案」+「退出试用并继续」（退出后保持内存中 token 直接切入未登录态）。

### 5.2 财务分账与自定义分摊交互流程（部分 B）

1. **权限裁剪与二级切换**：
   - 具备严格 `finance:manage` 时，「财务」页呈现二级切换 `账目与结算` | `分账规则`（有冲突或离项生效规则时挂提醒圆点）；
   - 仅含 `project:manage` 无 `finance:manage` 时，无「分账规则」标签，且「账目与结算」只展示基础 4 格经营指标与收支明细（不展示按人净额/转账/公款拨付，避免反推权重/补贴，P0-06）。
2. **「分账规则」面板**：
   - 顶部处理条：逐条独立裁决的绑定冲突卡（展示账号当前规则 vs 原档案规则，点击某一条不影响其余冲突，P1-13）+ 离项/归档显式规则橙标告警条（一键停用）+ 全员未参与提示条。
   - 规则清单：开关「参与公款池」→ 权重输入（4 位小数，实时显示占比 `%`）→ 亏损承担（`正常承担` / `不承担亏损` / `亏损上限` + 上限金额）→ 固定补贴（所有人可填）；底部吸底保存条含「试算对比」「重置」「保存规则」。
3. **单笔分摊与修改金额**：
   - 「记一笔」中支出提供 4 选 1 分段控件：`公款池` / `指定均摊` / `按权重` / `按具体金额`（每项正整数分 `>= ¥0.01`，底部实时核对 `已分配 / 总额` 与快捷按钮「均摊填入」「补齐尾差」）。
   - 修改 `amount` 模式总额时自动展开各人金额行；当 `新总额分数 >= 分摊人数` 时提供「按原比例缩放」按钮，不足时禁用缩放并提示先删减分摊人（P1-11）。
4. **结算拆解与资金缺口展示**：
   - 顶部基础经营指标带 + 公款池分配明细行；
   - 预警区：未分配亏损/资金缺口预警、超限回退预警、绑定冲突提示；
   - 按人净额支持点击展开 7 项公式拆解；
   - 结算建议明确分四块展示（按需出现）：**成员间转账** / **当前可执行公款拨付** / **待筹资应付（资金缺口）** / **需缴回项目公款**。

### 5.3 全量中文文案表（按钮 / 状态 / 空态 / 加载态 / 成功与错误提示）

| 类别 | 场景 | 规范中文文案 |
|---|---|---|
| **导航与页头** | 人员与财务入口 | `人员` / `财务` / `账目与结算` / `分账规则` |
| **人员操作按钮** | 主操作 / 表单 / 行内 | `录入人员` / `批量录入` / `通用邀请链接`；`保存` / `保存并继续添加`；`解析为列表` / `确认录入（{n} 人）` / `重试失败行（{n}）`；`邀请加入` / `重发邀请` / `撤销邀请` / `编辑` / `手动关联账号` / `归档` / `恢复` / `移出活动` |
| **人员状态与标签** | 5 态徽记 / 极简财务标 | `已绑定` / `未绑定` / `待加入` / `已归档` / `已离项`；`参与公款池` / `仅核算收支` / `固定补贴` / `规则待确认` |
| **邀请落地与准入** | 标题 / 双标签 / 动作 | `活动专属邀请` / `确认你的分工信息后，即可快速加入协作`；`注册新账号并加入` / `已有账号登录并绑定`；`完成注册并加入` / `登录并绑定` / `确认加入并绑定档案` / `切换其他账号` / `退出试用并继续` |
| **邀请提示与警示** | 截断恢复 / 免码提示 / 知情确认 / 高权警示 / 一次性链接 | `链接似乎不完整，请粘贴收到的完整邀请链接继续` / `该活动未开启免码注册，新用户需同时填写管理员系统邀请码，已有账号可直接登录绑定` / `将以下预录入联系方式合并至我的个人资料（仅追加新项，不覆盖已有联系方式）` / `该角色包含管理权限，建议缩短有效期并仅通过私聊发送给本人，切勿发至公开群聊。` / `关闭窗口后将无法再次查看原链接；如需补发可点击「重发邀请」，旧链接将自动作废。` / `试用环境不支持生成免邀请码注册链接。` |
| **手动关联风险** | 财务归并二次确认 | `该档案名下有 {n} 笔历史收支或已配置分账规则，关联后历史财务归属将永久归并至所选账号，请确认无误。` |
| **财务分账与拆解** | 规则 / 模式 / 明细 / 分栏 | `参与公款池分账` / `不参与盈利分成（仅核算垫付报销、单笔分摊与补贴）`；`正常承担` / `不承担亏损` / `亏损上限`；`公款池` / `指定均摊` / `按权重` / `按具体金额`；`垫付` / `代收` / `单笔指定分摊` / `固定补贴` / `盈利分成` / `亏损承担` / `超限回退` / `最终净额`；`成员间转账` / `当前可执行公款拨付` / `待筹资应付（资金缺口）` / `需缴回项目公款` |
| **财务预警横幅** | 超限回退 / 未分配 / 绑定冲突 | `本次亏损已超出全员担亏上限（可承载 ¥{cap}），超限部分 ¥{fallback} 已按原始分账权重回退分摊。` / `当前公款池存在 ¥{amount} 未分配{type}（暂无人员参与公款池分账），请前往「分账规则」配置。` / `有 {n} 位人员在账号绑定后存在分账规则冲突，当前已暂保留账号原有规则，请核对确认。` |
| **花名册空态** | 无数据 / 搜索无果 / 无归档 | `还没有录入活动人员，点击右上角「录入人员」或「批量录入」快速建档。` / `未找到匹配「{q}」的人员。` / `暂无已归档或已离项人员。` |
| **结算四态空态（P2-05）** | 1. 完全平账<br>2. 仅需可执行公款拨付<br>3. 存在未分配盈余/缴回<br>4. 存在未分配亏损资金缺口 | 1. `账目已平，无需转账`<br>2. `成员间无需互相转账，请按下方「当前可执行公款拨付」结清`<br>3. `暂无成员间转账，公款池尚有 ¥{amount} 未分配盈余，请前往「分账规则」配置参与人`<br>4. `当前公款现金（¥{cash}）不足覆盖全部应付（¥{payable}），资金缺口 ¥{gap}，请先在「分账规则」确认亏损分担人` |
| **加载态** | 骨架 / 提交态按钮 | 列表与落地页使用既有 `<Skeleton />`；按钮提交态：`保存中…` / `录入中…` / `生成中…` / `注册并加入中…` / `绑定中…` / `计算中…` |
| **成功提示（Toast）** | 人员 / 邀请 / 财务 | `已录入「{name}」` / `已成功录入 {n} 人` / `人员资料已更新` / `专属邀请链接已生成` / `已重新生成链接，原链接已作废` / `专属邀请已撤销` / `已关联，历史任务与账目已自动归并` / `欢迎加入「{project}」` / `分账规则已保存` / `规则冲突已确认` / `已记账` / `金额与分摊已更新` / `CSV 文件已导出` |
| **错误提示（Error）** | 并发 / 权限 / 校验 / 溢出 | `邀请链接无效、已失效或角色权限已变更，请联系管理员重发` / `该邀请正在处理中，请稍候重试` / `该邮箱已注册，请切换「已有账号登录并绑定」` / `预录入联系方式已更新，请核对最新内容后再确认` / `重复提交的批量请求内容不一致，请刷新重试` / `试用账号不可绑定正式活动档案，请退出试用后继续` / `无权授予超出自身权限或涉及受限可见范围的角色` / `角色变更已自动作废原专属邀请，请按需重新生成` / `参与者分账权重必须大于 0（最多 4 位小数）` / `各人分摊金额之和（¥{sum}）必须等于账目总额（¥{total}）` / `该笔账目为指定金额分摊，修改总金额时需同步调整各人金额` / `该账目已使用新版分摊配置，请刷新后在新版界面修改` / `累计金额超出系统安全计算上限，请核对异常大额账目` / `分账规则已被他人更新，请刷新最新配置后再保存` |

---

## 六、视觉与布局规范（严格延续 ANON 画册 Editorial 体系）

### 6.1 视觉系统继承与验收边界（修正 P2-04）

1. **三风格六态主题键精确对齐**：`minimal`（简洁）、`playful`（明快）、`anon-tokyo`（千早爱音樱粉 `#ff8899` / 冲浪绿 `#73d9be`）× `light` / `dark` 共 6 态，全部复用 `frontend/src/index.css` 既有变量与 `.editorial-*` 基础类，零新增配色体系。
2. **对比度与触控真机验收声明（P2-04）**：
   - 不做「六主题已全部自动达 WCAG AA」的空口声明；已检出现有 `playful` 浅色主题 `--destructive: #e11d48` 在 `--background: #faf7ff` 上对比度约 **4.43:1**（略低于正文字号 4.5:1），新建预警与错误提示区优先使用 `--destructive-soft` 背景配 `--destructive-soft-foreground`（高对比软底条），并将 6 态对比度检查纳入阶段验收。
   - 现有 `index.css:398` 图标按钮 `min-width: 2.75rem` 仅覆盖 `.editorial` 后代，未命中 Radix Portal 弹层内的 `size="icon-xs"`；新增样式须同步补充 `html:has(.editorial) [data-form-overlay] [data-slot='button'][data-size^='icon']` 在移动端（`< 48rem` / `pointer: coarse`）下的 `min-width: 2.75rem` 覆写，确保弹层内删行/清空图标按钮触控达标。
3. **`FormOverlay` 硬约束**：所有含输入控件弹层一律经 `FormOverlay` 渲染浮动居中 Dialog（增可选 `size?: 'default' | 'wide'`：`sm:max-w-lg` vs `sm:max-w-2xl`），**禁止**移动端底部 `Sheet` 表单。
4. **徽记与数字排版**：`已绑定` → `Badge[success-soft]`、`待加入` → `Badge[warning-soft]`、`未绑定` → `Badge[outline]`、`已归档/已离项` → `Badge[secondary]`；全部金额与占比使用 `tabular-nums` + `formatCents` 整数格式化 + 排版减号 `−`。

### 6.2 核心页面桌面与移动端响应式布局草图（算例严格守恒，修正 P2-05）

#### 1. 统一「人员」花名册（桌面 & 移动）

```text
桌面端（>= 768px）
┌──────────────────────────────────────────────────────────────────────┐
│ 人员                                   [批量录入] [录入人员]  [⋯]     │
├──────────────────────────────────────────────────────────────────────┤
│ [🔍 搜索姓名、岗位、联系方式…                  ]                       │
│ (全部 12)  (已绑定 5)  (未绑定 4)  (待加入 3)  (已归档 2)              │
├──────────────────────────────────────────────────────────────────────┤
│ [陈] 陈晓  [已绑定]  · 参与公款池              主办        [编辑] [⋯] │
│      chen@example.com · 岗位：舞台统筹 · QQ 123456                    │
├──────────────────────────────────────────────────────────────────────┤
│ [夏] 小夏  [待加入]  · 仅核算收支              一般staff   [重发] [⋯] │
│      链接有效至 12-21 14:30 · 岗位：检票支援 · QQ 654321              │
├──────────────────────────────────────────────────────────────────────┤
│ [明] 阿明  [未绑定]  · 仅核算收支              美工    [邀请加入] [⋯] │
│      岗位：展板与场刊制作 · 微信 aming_01                              │
└──────────────────────────────────────────────────────────────────────┘

移动端（< 768px）：页头标题 + [⋯]，下一行等宽 [录入人员] [批量录入]（>=44px）；
行内主操作置底左对齐，触控高度 >= 44px。
```

#### 2. 财务「账目与结算」与「分账规则」（自洽算例：T=200, I=100, E_c=700, S=200 → R=-600）

```text
财务                                     [门票设置] [导出 CSV] [+ 记一笔]
[ 账目与结算 ]  [ 分账规则 ● ]   ← 仅严格 finance:manage 可见

── 视图 A：账目与结算 ─────────────────────────────────────────────────
┌──────────────┬──────────────┬──────────────┬──────────────┐
│ 门票收入      │ 其他收入      │ 总支出        │ 经营结余      │ (.editorial-band)
│ ¥200.00      │ ¥100.00      │ ¥700.00      │ −¥400.00     │
└──────────────┴──────────────┴──────────────┴──────────────┘
公款池明细：补贴前 −¥400.00 · 固定补贴 ¥200.00 · 可分配 −¥600.00 · 含超限回退 ¥150.00
[!] 本次亏损已超出全员担亏上限（可承载 ¥450.00），超限部分 ¥150.00 已按原始权重回退分摊。

按人净额（点击展开拆解）                  │ 结算建议
────────────────────────────────────────┼────────────────────────────────
▾ 陈晓  [含超限回退]           +¥662.50 │ 成员间转账
  垫付 +¥700.00 · 亏损 −¥0.00           │   小夏 → 陈晓          ¥475.00
  超限回退 −¥37.50                      │   林木 → 陈晓          ¥187.50
▸ 阿明  [未绑定]               +¥200.00 │
▸ 小夏  [未绑定][含超限回退]    −¥475.00 │ 当前可执行公款拨付（门票池 ¥200.00）
▸ 林木  [已离项][含超限回退]    −¥187.50 │   项目公款 → 阿明      ¥200.00
  （净额合计 +¥200.00 = 门票公款 ¥200.00）│   资金缺口 ¥0.00

── 视图 B：分账规则 ───────────────────────────────────────────────────
┌──────────┬──────────┬──────────────┬────────────────────────┐
│ 参与公款池│ 总权重    │ 固定补贴合计  │ 亏损保障               │
│ 3 / 4 人 │ 4.0000   │ ¥200.00      │ 1 人免亏 · 2 人封顶    │
└──────────┴──────────┴──────────────┴────────────────────────┘
陈晓 [已绑定]  [开关:参与]  权重 [1    ](25.00%)  [不承担亏损 ▾]       补贴 [0.00  ]
小夏 [未绑定]  [开关:参与]  权重 [2    ](50.00%)  [亏损上限 ▾] [300]   补贴 [0.00  ]
林木 [已离项]  [开关:参与]  权重 [1    ](25.00%)  [亏损上限 ▾] [150]   补贴 [0.00  ] [橙标:已离项仍生效 · 停用]
阿明 [未绑定]  [开关:关闭]  仅核算垫付报销、单笔分摊与补贴              补贴 [200.00]
──────────────────────────────────────────────────────────────────────
未保存修改（2 人）                        [试算对比] [重置] [保存规则]
```

### 6.3 前端组件拆分建议

- **阶段一**：`MembersTab.tsx`（统一花名册，替代 `ExternalMembersPanel.tsx`）、`PersonFormOverlay.tsx`、`BatchPeopleOverlay.tsx`、`PersonalInviteOverlay.tsx`、`PersonPicker.tsx`、`pages/PersonalInviteAccept.tsx`（含 Fragment 读取清除与粘贴恢复）。
- **阶段二**：`finance/FinanceOverview.tsx`、`finance/FinanceRulesPanel.tsx`、`finance/FinanceSettlement.tsx`、`finance/ExpenseAllocationEditor.tsx`、`finance/FinanceEntryOverlay.tsx`、`lib/money.ts`（统一 `formatCents`）。

---

## 七、演示站、OpenAPI 与测试验收矩阵

### 7.1 纯前端演示站（`frontend/src/demo/`）同步与视角切换设计（修正 P1-15）

鉴于演示站数据库存在 `sessionStorage`、无法跨标签页共享且默认自动写入主办 token，必须配套完整的**同标签页演示视角切换机制**：

1. **演示视角切换条（挂在 `DemoBanner` 内，仅 `VITE_DEMO=true` 构建）**：
   - 支持一键在「**主办（当前演示管理员）**」「**未登录受邀访客**」「**已有活动成员（一般staff）**」及「**刚注册的新成员**」间瞬时切换（直接同步更新 `db.currentUserId` 与 `localStorage` 演示 token，退出登录同步置 `db.currentUserId = null` 防刷新自动回弹为主办）。
   - 修复 `demo/handlers/auth.ts` `/auth/login` 强绑 `db.currentUserId` 的旧实现，改为按提交邮箱匹配演示库用户并支持专属邀请免码注册建新用户后切入该身份，随时可一键切回主办查看归并效果。
2. **严格白名单序列化与权限模拟对齐**：
   - 修复 `demo/helpers.ts` 与 `demo/handlers/projects.ts` 直接透传原始档案对象的写法，全部经白名单序列化函数输出，绝不泄露 `inviteTokenHash`/`bindingOpId` 等内部字段；
   - 演示站 `aggregate.ts` 看板财务摘要与财务 GET/附件下载按当前演示视角权限严格裁剪（切换为普通 `一般staff` 时看不到 `FinanceRuleSet`、`perPerson`、他人账目与他人凭证附件）。
3. **版本与种子演进**：
   - 阶段一升级 `DB_VERSION = 10`（补 `duty`、`roleName`、待加入示例人员、未绑定实物负责人、未绑定垫付账目）；
   - 阶段二升级 `DB_VERSION = 11`（引入同源 `financeKernel.ts`、补贴+封顶+超限回退种子与按权重/指定金额账目）。

### 7.2 OpenAPI 与文档同步清单（补全 P2-06）

- `backend/scripts/check-openapi-coverage.ts`：阶段一挂载 `publicInvitesRouter`（`/api/public/invites`）与新增管理员授权路由。
- `docs/openapi.yaml`：新增 `PersonRef`、`PersonRosterItem`、`PublicPersonalInvitePreview`、`TransactionAllocation`、`FinanceRuleSetView`、`FinanceSummaryV2`（含 `executablePayouts`/`unfundedPayables`/`fundingGapCents`）；公开端点声明 `security: []`。
- **合并前全量同步文档**：`README.md`（P2-06 补齐）、`docs/features.md`、`docs/api.md`、`docs/openapi.yaml`、`docs/readme.md`、`docs/file-index.md`、`frontend/src/components/help/content.ts`、`frontend/src/components/onboarding/tour.ts`、`backend/src/services/qqHelp.ts` 与帮助截图；阶段二同提交移除 `designs/改进建议.md` 第 80 项并追加 `designs/已执行变更记录.md`。
- **外部 `anon-mcp` 联动**：阶段一合入前同步升级 `anon-mcp` 契约以支持 `allocation` 与 `PersonRef`（避免旧客户端按空 `splitAmong` 误判），专属邀请签发保持 `rejectApiKey` 不开放给 MCP。

### 7.3 分阶段自动化测试与实机验收矩阵

#### 阶段一（`feat/people-roster`）必测用例

| 测试域 | 必测场景（含 P0 故障注入） |
|---|---|
| `tests/personal-invites.test.ts` | 1. 生命周期：签发/重发/撤销、一次性原文、改角色/归档自动作废、角色权限扩大消费返回 410；<br>2. 公开预览白名单与未授权项目免码受限（P0-03）；<br>3. 老账号知情确认：`preview-personal-authenticated` 版本校验、`profileVersion` 变化 409、联系方式同步失败不回滚绑定（P1-02）；<br>4. **3 项 P0-01 故障注入**：① 旧请求暂停超过 30s 被新请求接管后恢复执行，严禁激活旧账号或覆盖绑定；② 提交点落库成功但响应超时丢失，重试/恢复必须前滚激活而非误删已绑账号；③ 清扫器与正在提交的请求并发，清扫器不得清理不属于旧 `opId` 的活跃产物；<br>5. **P0-02 围栏**：老账号新建 `pending_bind` Membership 中途失败自动清理且不泄露任何权限；清扫器覆盖三入口超时锁；`pending_invite` 在登录/refresh/JWT/API Key/tool-launch/QQ/候选查询 7 处全拦截；旧 `ProjectInvite` 竞态原子抢占与失败回滚；<br>6. **P0-04 试用隔离**：试用用户另建项目继承 `isTrial: true`、种子中断残留、双向拦截与全派生项目级联清理；<br>7. **P0-05/06 防提权**：角色 CRUD、成员改角色/移除、`visibility.roleNames` 白名单防绕过、`custom-tools/:toolId/launch` 拒绝 API Key。 |
| `tests/external-members.test.ts` | 花名册统一投影、空 `roleName` 建档兼容旧测、角色删除全量保护与恢复清空失效角色、批量录入 `ExternalMemberBatchReceipt` 同键重放/异摘要 409/失败行重试、手动关联 `link-check` 财务历史二次确认、离项历史对普通成员脱敏邮箱与联系方式。 |
| `tests/physical.test.ts` | `/physical/items` 混合负责人增改查与绑定后聚合筛选、归档留存与成对索引校验。 |
| `tests/finance.test.ts` + `tests/files.test.ts` + `tests/qq-materials-finance.test.ts` | 未绑定付款/均摊与归并累加守恒；离项债权保留；`File.purpose='finance_attachment'` 删账后/上传失败后/离项创建者/无权成员均拒下载；QQ 合并候选集判重与 4 项契约更新断言。 |

#### 阶段二（`feat/finance-sharing`）必测用例

| 测试域 | 必测场景 |
|---|---|
| `tests/finance-kernel.test.ts`（无 DB 纯函数） | 1. 黄金算例 `#1–#8`（含 P0-09 无门票亏损、补贴超额、部分门票不足多人）逐分断言；<br>2. ≥ 80,000 组组合穷举验证全部 4 组守恒与资金可执行不变量；<br>3. 入口非法输入（零权重、重复经济键、负上限）断言拒绝；<br>4. 大金额 `formatCents` 与溢出 `422` 测试；导出共享 JSON 向量供演示站 `financeKernel.ts` 校验逐分一致。 |
| `tests/finance-rules.test.ts` | 1. **P0-06 响应裁剪**：仅 `project:manage` 无 `finance:manage` 无法读 `/rules`、`/preview`、`scope=settlement` CSV，且 `GET /finance` 不含 `perPerson`/`perUser`/`settlement`/`poolPayouts`；无 `finance:manage` scope 的 API Key 全拦截；<br>2. **P0-08 单文档 CAS**：整表 PUT 并发 `expectedRevision` 409、改单人规则不污染其余成员 `source: 'default'`、同账号并发绑多档案 CAS 重试、多冲突逐项独立解决、离项重入项规则优先级；<br>3. 试用级联销毁清空 `FinanceRuleSet`。 |
| `tests/finance.test.ts` + `tests/qq-materials-finance.test.ts` | 单笔 `weighted`/`amount` 校验与 PATCH 全矩阵（旧 `splitAmong` 遇新版返 409、新旧付款人冲突 400、支出↔收入切换、缩放人数边界）；CSV 排除不参与者的无关公款交易 + 公式注入防护；QQ 不等额引导网页；风险码 `finance:over_budget` 零收入不误报。 |

#### 每阶段交付前必过质量门命令（子 Shell 可直接顺序执行，P2-06）

```bash
# 0. 依赖锁文件对齐核验（确认实际为 Mongoose 9.13.4）
(cd backend && node -p "require('mongoose/package.json').version")

# 1. 后端全量测试 + TypeScript 类型检查 + OpenAPI 覆盖率双向校验
(cd backend && npm test && npm run typecheck && npx tsx scripts/check-openapi-coverage.ts)

# 2. 前端生产构建 + 演示站构建 + 会话安全回归
(cd frontend && npm run build && npm run build:demo && node scripts/check-session-security.mjs)

# 3. 容器化实机验收（内置 FerretDB v2：记录镜像 digest 并实测索引/CAS/并发/trust proxy）
docker compose -f docker-compose.prod.yml up -d --build backend frontend
docker inspect --format='{{.Config.Image}} {{index .RepoDigests 0}}' "$(docker compose -f docker-compose.prod.yml ps -q ferretdb)"
curl -sf "http://localhost:${WEB_PORT:-8080}/api/health"
# 容器内必验：多条 inviteTokenHash=null 写入无 E11000、FinanceRuleSet 单文档 CAS 并发、
# 专属邀请注册并发抢占与崩溃恢复、多跳代理下 req.ip 真实取值

# 4. 移动端与视觉真机验收（合并前）
# - 6 态主题对比度（重点复核 playful 浅色报错与 soft 提示条）+ Portal 弹层图标 >=44px 触控区
# - 微信 / QQ 内置浏览器打开 /invite/person#<token> 识别与粘贴恢复链路实测

# 5. Pages 分支预览（前端有页面变更必做）
git push -u origin <branch>
# 核验 https://<branch>.anon-19b.pages.dev 返回 200 且含新构建特征与演示视角切换条
```
