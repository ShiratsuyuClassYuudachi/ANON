# ANON

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

面向展会、同人志即卖会、舞台演出、校园祭等线下活动组织团队的**全流程协作与现场执行系统**。

> **Activities, Neatly Organized & Noted** ——「活动，被井然地组织与记录」。名称亦呼应 *anonymous*：团队共用社媒密码默认在浏览器端完成 PBKDF2 + AES-GCM 加密，服务端零明文落库。

---

## 核心亮点

- **全周期一处收口**：以「活动」为单位串联多场统筹（跨活动「今天待我处理」、下一届结构选择性复制）、筹备期（看板、倒排待办、经费对账、物料送印、账号保险库）与执行期（岗位排班、离线现场模式、舞台审片定稿、免计时查表大屏、失物公开查找）。
- **单账号先行，按需绑定**：在统一「人员」花名册内单人连录或批量建档全体岗位与临时志愿者，未注册即可直接接待办、排班、管实物与记账；日后发送专属邀请链接注册或登录，自动绑定并归并历史记录。
- **展后零争执对账闭环**：原账补凭证与两步更正留痕（乐观锁防覆盖）、公款池精细分账规则与试算、不可变结算版本快照、严格零泄露脱敏个人对账单，以及不污染经营成本的独立实付转款与剩余差额追踪。
- **物料批量换稿与送印验收**：支持最大 1GB 分片上传、一次 50 稿的批量预览入库表、锁定实际送印版本（原单改版 vs 另开加印）以及分批到货五口径数量守恒验收。
- **舞台全流程与免计时现场执行**：从表格粘贴导入、手机 4 步自助报名与私人回执、一屏审片按版本投票、三向差异同步、正式件三渠道收件试播，到不可变定稿发布、增量播放包、免计时双岗查表回执与免登录深色候场大屏。
- **三渠道通知与 QQ 机器人整理工作台**：统一驱动邮件、Web Push 与 QQ 机器人（单聊全量 + 多群精选）；支持 QQ 一句话 AI 建待办/记账/报名、分段传物料、私聊交正式件、聊天记录导出 Markdown、私聊主动整理草稿与网页整理工作台回挂原件。
- **三套日夜主题与移动端优先 PWA**：内置「简洁」「明快」「anon tokyo」（千早爱音樱粉 × ESP 冲浪绿）六种主题组合；桌面端采用企划册书脊目录，手机端支持添加到主屏幕与现场断网离线打卡。
- **零外部依赖一键自托管**：Docker 生产编排内嵌 FerretDB（PostgreSQL 存储）与 MinIO 对象存储，一条命令即可拉起完整整栈，亦可平滑切换外接 MongoDB 与云端 S3。

---

## 功能与界面预览

### 1. 我的活动：跨活动「今天待我处理」与下一届结构复用

- **跨活动待处理工作台**：顶部可折叠卡片按活动与「逾期与临近 / 等我确认 / 等他人回复」三栏聚合待办、排班、舞台审核/正式件/定稿回执、QQ 整理草稿、物料跟货破损与财务待收讫转款；权限撤权零泄露，单模块异常优雅降级。
- **从往届复制结构**：两步向导（只读预览 + 幂等创建），按目标时区日历日偏移换算新排期并标出过期项，严守零私密残留白名单（绝不带入旧成员、联系方式、QQ 群绑定、财务、文件原件与旧报名行）。

![我的活动](frontend/public/help/projects.png)

### 2. 活动看板与倒排待办

- **活动看板**：开展倒计时、8 阶段步进器、关键里程碑、个人视角 / 活动全貌双视图、待我处理就地操作、分级公告（「我已知悉」确认名单）与 8 类自动风险巡检忽略闭环。
- **待办排期**：顶部回车极速添单、开展倒排日期录入（按「开展前 N 天 + 时刻」换算绝对时间）、正式成员与未注册档案混合指派、阶段进度时间线与模板复用。

![活动看板](frontend/public/help/tab-dashboard.png)

![待办排期](frontend/public/help/tab-todos.png)

### 3. 财务记账、分账规则与展后实付对账

- **记账与更正留痕**：多票种票房核算；日常支出支持公款池 / 指定均摊 / 按权重 / 按具体金额四种分摊，可勾「稍后补凭证」、触发 48 小时相似账提醒；支持原账补传/移除凭证、两步变更对照与必填更正原因、版本乐观锁防并发覆盖及完整更正时间线。
- **分账规则与结算快照**：严格 `finance:manage` 配置自由权重、不承担亏损、亏损上限（水填充重分）与刚性固定补贴，支持草稿试算对比；一键固化只读结算快照、变脏检测与跨版逐人差额拆解。
- **零泄露个人单与实付追踪**：按人生成不含他人净额与公款总汇总的脱敏个人对账单（一键复制私发 QQ / 个人 CSV / TXT）；独立登记实付转款（绝不计入经营成本），支持回执隔离、确认收讫 / 代记 / 争议 / 冲销与跨版本剩余差额自动核算。

![财务与展后对账](frontend/public/help/tab-finance.png)

### 4. 文件资料库、批量换稿与送印分批验收

- **文件资料与 50 稿批量预览表**：两级分类与规格组归集，单文件最大 1GB 分片上传，支持位图、PDF、Markdown 与常见音视频安全在线预览；「批量上传 / 换稿」一次暂存最多 50 稿，按 `sha256` 与可见范围自动识别新建/追加（新旧缩略图并排对照）/去重/重名待定，冲突仅单行退回重试。
- **锁定送印版与五口径分批验收**：在文件任意版本锁定实际送印版（或纯线上交付），传新稿自动提示「交付后有更新」供选择**原单改版**或**另开加印批次**（409 引用删除保护）；实物清单支持单批与同车多批验收，强守恒校验并分列「累计送到 / 原单未到 / 破损待处理 / 备齐合格 / 即时可用库存」五口径，破损可按补印 / 退款 / 接受差异结案。

![物料与版本管理](frontend/public/help/tab-materials.png)

### 5. 平台账号保险库与现场排班模式

- **平台账号**：提供完整账号、二步验证辅助（展示持号人联系方式）与外部联系人三种模式；密码默认在浏览器本地经 `PBKDF2（60 万次 SHA-256）+ AES-GCM` 加密落库，配合高于管理权限的「可见范围」白名单。
- **现场排班与离线现场模式**：按时段地点排岗并预警人力缺口，支持本人确认与管理员代操作，一键生成按人分页 A4 排班单；开展当日切入极简大字号「现场模式」，一屏完成签到打卡、舞台免计时定稿查表与双岗回执、六分类异常上报、失物快录与直拨电话，断网操作暂存本地队列联网自动同步。

![平台账号保险库](frontend/public/help/tab-accounts.png)

![现场岗位排班](frontend/public/help/tab-work.png)

### 6. 舞台全流程、失物招领与自定义工具

- **舞台报名与正式交付件**：批次级委派（负责人/评审/拍板人）、Excel/WPS 粘贴列映射导入、手机 4 步自助报名（`/s/form/:token` + 8MB 断点续传 + 私人回执 `/s/receipt/:token`）、一屏审片按版本投票、双口径脱敏 CSV、三向差异同步，以及网页 / QQ 私聊「交件」/ 免注册补交链（`/s/deliverable/:token`）正式件收件试播采纳。
- **舞台编排、定稿快照与大屏**：拖拽/键盘排表自动推算时刻与换台间隔，选列导出 2 倍高清 PNG；支持岗位委派、预检门禁原子定稿、`sha256` 增量播放包与三岗导出；提供免计时「查看定稿」双岗查表回执与离线安全缓存，亦支持可选「执行模式」与免登录深色「现场大屏」（`/screen/:token`）。
- **失物招领与自定义工具**：全员可拍照登记遗失物并开启免登录公开查找页（`/lf/:token`）；外部 Web 组件支持沙箱 iframe 或新窗口接入，经安全握手兑换按最小权限实时求交的 `anonk_` API 密钥。

![舞台报名审核](frontend/public/help/stage-signup.png)

![舞台时间编排](frontend/public/help/stage-rundown.png)

### 7. 统一人员花名册与 QQ 机器人协作

- **人员与权限**：单张花名册统筹正式成员与未注册协作者，支持连续/批量录入、专属邀请链接自动归并历史记录，以及 15 项权限点与自定义角色矩阵。
- **QQ 机器人与整理工作台**：支持个人单聊全量通知与多群逐群订阅；支持群@/私聊 AI 建待办、文字记账、舞台报名、私聊交件、分段传物料、导出聊天记录为 Markdown，以及私聊主动回复「整理」提取草稿、两步核对记账与网页「整理草稿工作台」回挂原件。

![人员花名册](frontend/public/help/tab-members.png)

---

## 快速开始

### 方式一：Docker 一键整栈部署（推荐）

无需宿主机安装 Node.js 或数据库，一条命令拉起完整生产环境（内嵌 FerretDB + PostgreSQL、内嵌 MinIO、后端 API 与非特权 Nginx，仅暴露单一端口）：

```bash
echo "JWT_SECRET=$(openssl rand -hex 32)" > .env   # 必填（≥32 字符），完整环境变量见 docs/readme.md
docker compose -f docker-compose.prod.yml up -d --build
# 访问 http://localhost:8080（在 .env 设置 WEB_PORT 可改端口）
```

### 方式二：本地源码开发

环境要求：Node.js `20.19+`（推荐 22 LTS）与 MongoDB（可直接用仓库开发编排起 `mongo:7`）。

```bash
docker compose up -d                                  # 启动开发用 MongoDB (:27017)
cp backend/.env.example backend/.env                  # 按需填写 JWT_SECRET 与 SUPER_ADMIN_EMAIL
cd backend && npm install && npm run dev              # 启动后端 API (:4000)
cd frontend && npm install && npm run dev             # 另开终端启动前端 (:5173，自动代理 /api)
```

浏览器打开 `http://localhost:5173`：用 `SUPER_ADMIN_EMAIL` 注册首个账号（免邀请码自动成为超管）→ 顶栏「管理」页生成邀请码 → 团队成员凭码注册。

### 方式三：免注册快速体验

- **试用沙箱**：默认开启 `TRIAL_EMAIL=admin@test.com`，在登录页输入该邮箱加任意 ≥8 位密码即建 24 小时独立隔离演示环境。
- **纯前端演示站**：执行 `cd frontend && npm run build:demo` 产出零后端静态演示包（浏览器内 Mock 全部业务契约，可直接托管至 Cloudflare Pages）。

---

## 架构与技术栈

```text
浏览器 / 手机 PWA
  └─▶ [可选] Cloudflare Worker 边缘层（静态资产托管 + /api 反代 + QQ Webhook 边缘验签应答）
        └─▶ Nginx 非特权容器（SPA 回退 + 安全响应头 + 1025MB 大文件反代）
              └─▶ Express 4 + TypeScript 后端（JWT 双令牌轮换 / anonk_ 密钥收窄 / RBAC + 可见范围）
                    ├─▶ MongoDB 协议存储（默认内嵌 FerretDB v2 + PostgreSQL，可切换外接 MongoDB）
                    └─▶ 文件与缩略图存储（默认内嵌 MinIO S3，可切换外部 S3 或本地磁盘）
```

| 层级 | 核心技术选型 |
| --- | --- |
| **后端 (`backend/`)** | Express 4 · TypeScript · Mongoose 9 · JWT (15m access + 30d 轮换 refresh) · Multer 2.5 · Sharp · Nodemailer / Web-Push / TweetNaCl · Vitest 4 + Supertest |
| **前端 (`frontend/`)** | Vite 6 · React 18 · TypeScript · Tailwind CSS v4 · shadcn/ui (Radix) · dnd-kit · driver.js · vite-plugin-pwa (Workbox + Web Push) |
| **边缘 (`worker/`)** | Cloudflare Workers (Static Assets + 源站反代 + QQ Bot Ed25519 边缘验签) |

---

## 文档地图

| 文档 | 适用对象与内容 |
| --- | --- |
| [docs/tutorial.md](docs/tutorial.md) | **全流程实战教程**：按一场线下活动从立项建组到展后对账、下一届复用的完整操作指南 |
| [docs/features.md](docs/features.md) | **功能参考手册**：按模块详述全部业务规则、权限矩阵与安全设计 |
| [docs/readme.md](docs/readme.md) | **部署与运维指南**：Docker 编排、环境变量全表、Cron 定时任务、Workers 边缘部署与安全基线 |
| [docs/api.md](docs/api.md) | **HTTP 接口契约**：全部端点的请求/响应结构、状态码与权限要求（人类可读版） |
| [docs/openapi.yaml](docs/openapi.yaml) | **OpenAPI 3.0 规范**：**285 个接口操作（213 条路径）**的机器可读规范（带自动覆盖率校验） |
| [docs/plugin-development.md](docs/plugin-development.md) | **自定义工具与 OpenAPI 指南**：外部 Web 组件接入、安全握手协议与脚本调用示例 |
| [docs/demo-site.md](docs/demo-site.md) | **纯前端演示站说明**：`build:demo` 构建原理、`DB_VERSION = 25` 种子与 Mock 内核 |
| [docs/file-index.md](docs/file-index.md) | **代码模块索引**：全库「文件 → 功能模块」与路由挂载速查表 |
| [docs/design.md](docs/design.md) / [docs/progress.md](docs/progress.md) | 早期架构设计记录与历史迭代日志 |

> 站点内亦内置图文帮助中心（`/help`），覆盖 **13 章**实战与模块说明，支持多词全文检索、角色场景速查、一键复制 QQ 指令与分享小节直链。

---

## 开发与质量门

提交代码或 PR 前，请确保全部质量门通过：

```bash
cd backend && npm test && npm run typecheck                  # 后端全量测试（66 文件 / 675 用例）与类型检查
cd backend && npx tsx scripts/check-openapi-coverage.ts      # 双向核对 Express 路由与 OpenAPI 覆盖率
cd frontend && npm run check:session && npm run build        # 前端会话安全回归（18 项）与生产构建
```

- 提交信息遵循 Conventional Commits（`feat:` / `fix:` / `docs:` / `chore:`）。
- 新增 shadcn 组件请锁定 `npx shadcn@3`（兼容当前 `components.json` 配置）。
- 依赖锁文件变更自动触发 `.github/workflows/dependency-scan.yml`（`osv-scanner` 漏洞扫描）。

### 构建依赖安全约束说明

当前 `frontend/package.json` 保留三项构建期传递依赖的临时 `overrides` 以保证零已知漏洞：
- `deepmerge` 固定为 `4.1.1`（规避 `GHSA-gcqx-w48m-w2h4`）；
- `@ts-morph/common` 下的 `minimatch` 指定 `^11.0.1`（修复 `GHSA-g3hv-75wg-m249`）；
- `workbox-build` 下的 `glob` 指定 `^14.0.2`（修复 `GHSA-3g3m-2fjr-6pw4`）。

---

## 许可证

[MIT](LICENSE) © 2026 ShiratsuyuClassYuudachi
