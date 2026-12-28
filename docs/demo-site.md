# 纯前端演示站（Cloudflare Pages）

不依赖任何后端、可公开访问的功能预览站：运行真实前端，在浏览器内拦截并 Mock 全部 `/api` 请求，预置一套完整中文示例数据，用于免注册展示 ANON 全部核心工作流（支持「简洁 / 明快 / anon tokyo」三套日夜主题）。

- **构建命令**：`cd frontend && npm run build:demo`（= `tsc --noEmit && vite build --mode demo`），输出目录 `frontend/dist/`。
- **与生产构建隔离**：demo 为 Vite `--mode demo` 构建变体；生产构建（`npm run build` + Docker / Workers）经动态 `import` + `import.meta.env.VITE_DEMO` 静态替换完全 tree-shake，**生产产物零 demo 代码与字符串**（可通过 `grep -c "anon-demo-db" dist/assets/index-*.js` 验证为 0），且 demo 构建自动摘除 VitePWA（不生成 `sw.js`，避免缓存 Mock 响应）。
- **演示种子数据（`DB_VERSION = 25`）**：
  - 2 个活动（「示例·夏日同人祭」+「示例·秋季 Live」），顶部内置 R1 跨活动「今天待我处理」工作台与 R2「从往届复制结构」向导；
  - 6 名已绑定成员 + 预录入未注册档案（支持统一花名册、批量录入与专属邀请演示）；
  - 15 条待办（含进度时间线与倒排演示）；
  - 财务全套数据：双票种门票、多笔收支与分账规则、F1 更正记录（`tx-06`）与待补凭证（`tx-07`）、F2 结算快照与脱敏个人对账单、F3 实付转款与收讫追踪；
  - 物料与实物全套数据：两级分类与 6 个资料（含可预览 SVG 海报/平面图、PDF 参展指南、Markdown 文案、CSV 摊位号表）、M1 50 稿批量上传预览表、M2「主视觉海报」锁定 `v1` 送印 200 张而最新已 `v2` 的「交付后有更新」示例、M3 首批到货 120 张（合格 116 / 破损 4 待处理）分批验收示例；
  - 3 个平台账号（微博账号可用口令 `demo` 走真实 PBKDF2 + AES-GCM 解密）；
  - 4 个现场岗位、排班单打印与离线现场模式；
  - 舞台全套数据：报名审核批次（含表格导入、自助报名、审片投票、三向同步与正式交付件）、舞台 Rundown（含定稿快照、免计时查表回执、执行模式与免登录大屏 `/screen/demo-screen-token`）；
  - QQ 整理草稿工作台种子（`/p/p-demo/intake/ib-demo-08`）；
  - 失物招领公开页（`/lf/demo-lostfound`）与 2 个自定义工具（含 OpenAPI 启动令牌与 `anonk_demo_*` 密钥兑换演示）。

---

## 部署（Cloudflare Pages）

- **线上演示地址**：`https://demo.anontokyo.design`（CNAME 指向 `anon-19b.pages.dev`，production branch = `main`，推送自动构建；功能分支自动生成 `https://<branch>.anon-19b.pages.dev` 预览地址）。
- **Pages Dashboard 配置**：

| 项 | 值 |
| --- | --- |
| 构建命令 | `cd frontend && npm ci && npm run build:demo` |
| 输出目录 | `frontend/dist` |
| 环境变量 | `NODE_VERSION=22`（或 `20`） |

- **SPA 深链回退**：由 `frontend/public/_redirects`（`/* /index.html 200`）提供，随构建拷入 `dist/`（Workers 部署脚本会自动剔除该文件防路由冲突）。

---

## 工作原理

1. **安装入口（`frontend/src/demo/install.ts`）**：`main.tsx` 在渲染前 `await import('./demo/install')`，写入 `localStorage['anon-token'] = 'demo-token'` 实现免登录直进；按 `DB_VERSION` 从 `sessionStorage['anon-demo-db']` 恢复或异步 `buildSeed()` 重建内存库；包装 `window.fetch` 将 `/api/*` 路由到内存处理器，其余静态资产与 `data:` URL 原样透传。
2. **表驱动路由（`router.ts` + `handlers/` 共 17 个业务域模块）**：字面量路由先于参数路由匹配，附约 80ms 轻量延迟以呈现骨架屏，未命中返回后端同款 `{ error: { code, message } }` 404 信封；非 GET 成功请求自动 `persist()`；`POST /api/auth/register` 固定返回 `403 demo_readonly`。
3. **实时聚合（`aggregate.ts`）**：活动列表、看板指标、财务结算内核（复用前端共享 `financeKernel`）、现场状态与跨活动待处理均按当前内存库实时重算，访客操作即时联动全局。
4. **文件与大附件策略**：种子附件复用 `frontend/public/demo/` 静态文件与内联 data URL；会话内上传支持最大 1GB 与 8MB 分片会话模拟，二进制存入 **IndexedDB** 并通过 Web Locks 保护活跃标签页引用，删除、还原示例数据或新开会话时自动清扫孤立 Blob。

---

## 会话保留与界面标识

- **按标签页隔离**：持久化仅写入 `sessionStorage['anon-demo-db']`，刷新不丢、关闭标签页即清，新标签页为全新种子；写满 `QuotaExceededError` 静默降级为纯内存态。
- **一键还原**：顶部 `DemoBanner` 提供「还原示例数据」按钮（清 `sessionStorage` + IndexedDB 孤立文件并重载）；无横幅页面由右下角 `DemoBadge`（`print:hidden` 且指针穿透）标识，生产构建中两者均静态消除。

---

## 维护约定与冒烟清单

- **同步维护**：后端新增前端调用的接口时，须在 `frontend/src/demo/handlers/` 补齐同契约路由（字面量先于参数）；修改种子结构须递增 `seed.ts` 的 `DB_VERSION` 并同步更新 `backend/tests/finance-demo.test.ts`。
- **冒烟清单**：
  1. `/` 自动进入 `/projects`：零真实 `/api` 网络请求，顶部可见「今天待我处理」与「从往届复制结构」；
  2. 活动看板：倒计时、阶段进度、指标带、风险、公告与近期日程随操作实时更新；
  3. 财务：补凭证/编辑更正留痕、保存结算快照与脱敏个人对账单、实付转款与剩余差额、UTF-8 BOM CSV 导出；
  4. 物料与实物：两级分类、v1/v2 预览切换、50 稿批量上传预览表、交付后有更新提醒与首批破损验收；
  5. 账号：微博条目输入口令 `demo` 本地解密显示 `Weibo@Demo2026`；
  6. 舞台与现场：报名审核总表、流程单定稿查表、`/screen/demo-screen-token` 深色大屏、`/p/p-demo/onsite` 现场模式与排班单打印页；
  7. QQ 草稿与失物：`/p/p-demo/intake/ib-demo-08` 整理工作台与 `/lf/demo-lostfound` 公开查找页；
  8. 会话与只读：刷新保留修改 → 「还原示例数据」重置；退出后登录页「进入演示」一键回站。
