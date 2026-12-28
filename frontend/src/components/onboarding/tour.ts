import { driver, type DriveStep } from 'driver.js';
import 'driver.js/dist/driver.css';
import { api } from '../../api/client';

/** 带页面跳转信息的导览步：path 存在时先经 react-router 导航到该页再高亮 */
type TourStep = DriveStep & { data?: { path?: string } };

/**
 * 跨页导览先导航，再等待目标页渲染锚点。财务步骤在启动前按权限过滤。
 */
export async function startTour(opts: { nav: (to: string) => void; projectId?: string }): Promise<void> {
  const { nav } = opts;
  const isDesktop = window.matchMedia('(min-width: 48rem)').matches;

  // 项目上下文：优先用调用方给的当前项目 id，否则取列表第一个；无项目则走全局精简版
  let pid = opts.projectId;
  if (!pid) {
    const d = await api<{ projects: Array<{ id: string }> }>('/api/projects').catch(() => null);
    pid = d?.projects[0]?.id;
  }
  // 权限预过滤：财务 Tab 不可见时不排入步骤（避免进度计数跳动与跳页闪烁）
  let canSeeFinance = true;
  if (pid) {
    const detail = await api<{ myPermissions: string[] }>(`/api/projects/${pid}`).catch(() => null);
    if (detail) canSeeFinance = ['project:manage', 'finance:manage', 'finance:add'].some((k) => detail.myPermissions.includes(k));
  }

  const projectSteps: TourStep[] = pid
    ? [
        { element: '[data-tour=project-card]', data: { path: '/projects' }, popover: { title: '活动状态一眼看清', description: '卡片汇总当前阶段、健康状态、开展倒计时与待办进度，点击即可进入该场活动。' } },
        { element: isDesktop ? '[data-tour=tab-nav]' : '[data-tour=mobile-tab-nav]', data: { path: `/p/${pid}` }, popover: isDesktop ? { title: '书脊目录栏', description: '左侧目录按筹备逻辑分为四组板块，底部可一键切入活动当天的「现场模式」。' } : { title: '底部快捷导航', description: '底栏直达看板、待办、财务与物料；现场、账号、工具、人员等其余板块收纳在右侧「更多」中。' } },
        { element: '[data-tour=tab-dashboard]', data: { path: `/p/${pid}?tab=dashboard` }, popover: { title: '看板：全局脉搏', description: '集中展示开展倒计时、阶段轨迹、待我处理与风险预警；支持切换「个人视角」与「活动全貌」。' } },
        { element: '[data-tour=tab-todos]', data: { path: `/p/${pid}?tab=todos` }, popover: { title: '待办：排期与催办', description: '输入事项回车即可快速添加，展开「详细设置」可指定负责人、开启开展倒排并设置自动提醒。' } },
        ...(canSeeFinance
          ? [{ element: '[data-tour=tab-finance]', data: { path: `/p/${pid}?tab=finance` }, popover: { title: '财务：记账、快照与实付对账', description: '支持原账补凭证与更正留痕、公款池分账规则试算、固化结算快照发脱敏个人对账单，以及展后实付转款与剩余差额追踪。' } } satisfies TourStep]
          : []),
        { element: '[data-tour=tab-materials]', data: { path: `/p/${pid}?tab=materials` }, popover: { title: '物料：批量换稿与送印验收', description: '「文件资料」支持 1 GB 分片与 50 稿批量预览表；切到「实物清单」可锁定送印版本、分批到货验收并结案破损差异。' } },
        { element: '[data-tour=tab-accounts]', data: { path: `/p/${pid}?tab=accounts` }, popover: { title: '账号：加密凭证库', description: '支持浏览器本地口令加密保管共用账号，或登记合作方联络方式，并按成员与角色精细控制可见范围。' } },
        { element: '[data-tour=tab-work]', data: { path: `/p/${pid}?tab=work` }, popover: { title: '现场：岗位排班与打印', description: '按时段地点创建现场岗位并安排人力（含未注册协作者），确认后可一键排版打印 A4 排班单。' } },
        { element: '[data-tour=tab-members]', data: { path: `/p/${pid}?tab=members` }, popover: { title: '人员花名册与专属邀请', description: '在一张花名册内单人/批量录入全部人员与岗位，按需发送专属邀请链接自动绑定并归并历史记录。' } },
        { element: '[data-tour=onsite-content]', data: { path: `/p/${pid}/onsite` }, popover: { title: '现场模式：开展当日专用', description: '大字号单手打卡、舞台定稿免计时查表与双岗回执、异常上报、失物快录与通讯录直拨，断网也能离线记录。' } },
      ]
    : [];

  const steps: TourStep[] = [
    { element: '[data-tour=new-project]', data: { path: '/projects' }, popover: { title: '立项或从往届复制结构', description: '可直接新建活动，或点旁边的「从往届复制结构」按新开展日只读预览并复用筹备骨架，顶部还有「今天待我处理」跨活动工作台。' } },
    ...projectSteps,
    { element: '[data-tour=docs-content]', data: { path: '/help' }, popover: { title: '帮助中心：13 章全流程手册', description: '按角色场景与模块分类，支持多词全文检索、一键复制 QQ 指令与分享小节直链。' } },
    ...(isDesktop
      ? [{ element: '[data-tour=theme-controls]', popover: { title: '三套风格与日夜模式', description: '可在「简洁」「明快」「anon tokyo」三套视觉风格及日夜模式间自由切换。' } } satisfies TourStep]
      : []),
    { element: '[data-tour=user-menu]', popover: { title: '账号与偏好中心', description: '个人资料、QQ 与推送通知绑定、API 密钥及重看导览都在这里。导览结束，祝筹备顺利！' } },
  ];

  const d = driver({
    steps,
    showProgress: true,
    progressText: '第 {{current}} 步 / 共 {{total}} 步',
    nextBtnText: '下一步',
    prevBtnText: '上一步',
    doneBtnText: '完成',
    // 后续页面尚未挂载。按当前 DOM 跳过锚点会让现场模式提前显示完成按钮。
    skipMissingElement: false,
    waitForElement: 5000,
    onNextClick: (_el, _step, { state }) => go((state.activeIndex ?? -1) + 1),
    onPrevClick: (_el, _step, { state }) => go((state.activeIndex ?? 0) - 1),
    onDoneClick: () => d.destroy(),
  });

  function go(idx: number) {
    const s = steps[idx];
    if (!s) {
      d.destroy();
      return;
    }
    const path = s.data?.path;
    if (path && window.location.pathname + window.location.search !== path) nav(path);
    d.moveTo(idx);
  }

  const first = steps[0]?.data?.path;
  if (first && window.location.pathname + window.location.search !== first) nav(first);
  d.drive(0);
}
