import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import {
  AlertTriangle,
  BellRing,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Compass,
  Copy,
  FolderKanban,
  HardHat,
  HelpCircle,
  Info,
  KeyRound,
  LayoutDashboard,
  Lightbulb,
  Link2,
  ListChecks,
  ListVideo,
  Rocket,
  Route,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wallet,
  X,
  ZoomIn,
  type LucideIcon,
} from 'lucide-react';
import {
  HELP_CHAPTERS,
  HELP_CHAPTER_ALIASES,
  HELP_GROUPS,
  HELP_QUICK_TOPICS,
  HELP_ROLE_GUIDES,
  type HelpCalloutTone,
  type HelpChapter,
  type HelpIconName,
  type HelpSection,
} from '../components/help/content';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';

const ICONS: Record<HelpIconName, LucideIcon> = {
  Rocket,
  Route,
  LayoutDashboard,
  ListChecks,
  Wallet,
  FolderKanban,
  KeyRound,
  HardHat,
  ClipboardCheck,
  ListVideo,
  Sparkles,
  BellRing,
  ShieldCheck,
};

interface SearchHit {
  anchor: string;
  chapterKey: string;
  sectionId?: string;
  chapterTitle: string;
  groupLabel: string;
  heading?: string;
  snippet?: string;
  score: number;
}

/** 去除轻量内联标记（`**bold**` 与 `` `code` ``），用于纯文本检索与摘要截取 */
function stripInlineMarkup(text: string): string {
  return text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
}

/** 安全渲染轻量内联标记：支持 **加粗** 与 `内联代码/权限点`，不解析任何 HTML */
function RichText({ text }: { text: string }) {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
          return (
            <strong key={i} className="font-semibold text-foreground">
              {tok.slice(2, -2)}
            </strong>
          );
        }
        if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
          return (
            <code
              key={i}
              className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.84em] font-medium text-foreground"
            >
              {tok.slice(1, -1)}
            </code>
          );
        }
        return <Fragment key={i}>{tok}</Fragment>;
      })}
    </>
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 截取首个命中词前后上下文摘录 */
function buildSnippet(raw: string, tokens: string[]): string {
  const clean = stripInlineMarkup(raw);
  const lower = clean.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const t of tokens) {
    const idx = lower.indexOf(t);
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = t.length;
    }
  }
  if (bestIdx < 0) return clean.slice(0, 96);
  const start = Math.max(0, bestIdx - 28);
  const end = Math.min(clean.length, bestIdx + bestLen + 56);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/** 多关键词搜索结果高亮（大小写不敏感） */
function Highlight({ text, tokens }: { text: string; tokens: string[] }): ReactNode {
  const clean = stripInlineMarkup(text);
  const valid = tokens.filter(Boolean);
  if (valid.length === 0) return clean;
  const re = new RegExp(`(${valid.map(escapeRegExp).join('|')})`, 'gi');
  const parts = clean.split(re);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark
            key={i}
            className="rounded-sm bg-warning-soft px-0.5 font-medium text-warning-soft-foreground"
          >
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/** 提取小节内全部可检索正文块 */
function sectionTexts(s: HelpSection): string[] {
  const blocks: string[] = [];
  if (s.summary) blocks.push(s.summary);
  if (s.paragraphs) blocks.push(...s.paragraphs);
  if (s.steps) blocks.push(...s.steps);
  if (s.bullets) {
    for (const b of s.bullets) blocks.push(b.label ? `${b.label}：${b.text}` : b.text);
  }
  if (s.commands) {
    for (const c of s.commands) blocks.push(`${c.cmd} — ${c.desc}`);
  }
  if (s.table) {
    if (s.table.caption) blocks.push(s.table.caption);
    blocks.push(s.table.headers.join(' · '));
    for (const row of s.table.rows) blocks.push(row.join(' · '));
  }
  if (s.callout) blocks.push(s.callout.title ? `${s.callout.title}：${s.callout.text}` : s.callout.text);
  if (s.faqs) {
    for (const f of s.faqs) blocks.push(`${f.q} ${f.a}`);
  }
  if (s.image?.caption) blocks.push(s.image.caption);
  return blocks;
}

const CALLOUT_STYLES: Record<HelpCalloutTone, { icon: LucideIcon; box: string; iconCls: string }> = {
  tip: {
    icon: Lightbulb,
    box: 'border-primary/25 bg-primary/5',
    iconCls: 'text-primary',
  },
  info: {
    icon: Info,
    box: 'border-border bg-muted/45',
    iconCls: 'text-muted-foreground',
  },
  warning: {
    icon: AlertTriangle,
    box: 'border-warning/35 bg-warning-soft/50',
    iconCls: 'text-warning-soft-foreground',
  },
};

export default function DocsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawChapter = searchParams.get('chapter');
  const resolvedChapter = rawChapter ? (HELP_CHAPTER_ALIASES[rawChapter] ?? rawChapter) : null;
  const activeKey = HELP_CHAPTERS.some((c) => c.key === resolvedChapter)
    ? resolvedChapter!
    : HELP_CHAPTERS[0].key;
  const paramSection = searchParams.get('section');

  const [query, setQuery] = useState('');
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(() =>
    paramSection ? `${activeKey}-${paramSection}` : null,
  );
  const [flashId, setFlashId] = useState<string | null>(null);
  const [zoomImage, setZoomImage] = useState<{ src: string; alt: string; caption?: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const tocNavRef = useRef<HTMLElement>(null);

  const currentIdx = Math.max(
    0,
    HELP_CHAPTERS.findIndex((c) => c.key === activeKey),
  );
  const current: HelpChapter = HELP_CHAPTERS[currentIdx] ?? HELP_CHAPTERS[0];
  const prevChapter = currentIdx > 0 ? HELP_CHAPTERS[currentIdx - 1] : null;
  const nextChapter = currentIdx < HELP_CHAPTERS.length - 1 ? HELP_CHAPTERS[currentIdx + 1] : null;
  const currentGroupLabel = HELP_GROUPS.find((g) => g.key === current.group)?.label ?? '';
  const ChapterIcon = ICONS[current.icon];

  const q = query.trim();
  const queryTokens = useMemo(
    () =>
      q
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    [q],
  );

  // 按 `/` 快捷键聚焦搜索框（不在输入框内时）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement | null)?.isContentEditable) return;
      e.preventDefault();
      inputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 多词全文检索 + 相关性排序：支持空格分多词（如「舞台 催补」「财务 对账单」「复制 下一届」）
  const hits = useMemo<SearchHit[]>(() => {
    if (queryTokens.length === 0) return [];
    const results: SearchHit[] = [];

    for (const ch of HELP_CHAPTERS) {
      const groupLabel = HELP_GROUPS.find((g) => g.key === ch.group)?.label ?? '';
      const chTitle = ch.title.toLowerCase();
      const chSub = stripInlineMarkup(ch.subtitle).toLowerCase();
      const chAll = `${chTitle} ${chSub} ${(ch.audience ?? '').toLowerCase()}`;

      if (queryTokens.every((t) => chAll.includes(t))) {
        const titleHits = queryTokens.filter((t) => chTitle.includes(t)).length;
        results.push({
          anchor: ch.key,
          chapterKey: ch.key,
          chapterTitle: ch.title,
          groupLabel,
          snippet: buildSnippet(ch.subtitle, queryTokens),
          score: 80 + titleHits * 25,
        });
      }

      for (const sec of ch.sections) {
        const anchor = `${ch.key}-${sec.id}`;
        const headingLow = sec.heading.toLowerCase();
        const kwLow = (sec.keywords ?? []).join(' ').toLowerCase();
        const blocks = sectionTexts(sec);
        const fullLow = `${chTitle} ${headingLow} ${kwLow} ${blocks.map((b) => stripInlineMarkup(b).toLowerCase()).join(' ')}`;

        if (!queryTokens.every((t) => fullLow.includes(t))) continue;

        let score = 10;
        for (const t of queryTokens) {
          if (headingLow.includes(t)) score += 35;
          if (kwLow.includes(t)) score += 24;
          if (chTitle.includes(t)) score += 10;
        }
        const matchedBlock =
          blocks.find((b) => {
            const low = stripInlineMarkup(b).toLowerCase();
            return queryTokens.every((t) => low.includes(t));
          }) ??
          blocks.find((b) => {
            const low = stripInlineMarkup(b).toLowerCase();
            return queryTokens.some((t) => low.includes(t));
          });

        results.push({
          anchor,
          chapterKey: ch.key,
          sectionId: sec.id,
          chapterTitle: ch.title,
          groupLabel,
          heading: sec.heading,
          snippet: matchedBlock ? buildSnippet(matchedBlock, queryTokens) : sec.summary,
          score,
        });
      }
    }

    return results.sort((a, b) => b.score - a.score);
  }, [queryTokens]);

  const setChapterParams = (chapterKey: string, sectionId?: string) => {
    const next: Record<string, string> = {};
    if (chapterKey !== HELP_CHAPTERS[0].key || sectionId) next.chapter = chapterKey;
    if (sectionId) next.section = sectionId;
    setSearchParams(next, { replace: false });
  };

  const switchChapter = (key: string) => {
    setQuery('');
    setChapterParams(key);
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const jumpToSection = (chapterKey: string, sectionId?: string) => {
    setQuery('');
    setChapterParams(chapterKey, sectionId);
    const targetAnchor = sectionId ? `${chapterKey}-${sectionId}` : chapterKey;
    setPendingAnchor(targetAnchor);
  };

  const jumpFromHit = (hit: SearchHit) => {
    setQuery('');
    setChapterParams(hit.chapterKey, hit.sectionId);
    setPendingAnchor(hit.anchor);
  };

  // URL 中携带 ?section=... 变化时滚动到位
  useEffect(() => {
    if (!paramSection) return;
    const anchor = `${activeKey}-${paramSection}`;
    if (document.getElementById(anchor)) {
      setPendingAnchor(anchor);
    }
  }, [activeKey, paramSection]);

  // 切章渲染完成后滚动至锚点、将焦点移入小节（键盘无障碍）并触发短暂高亮
  useEffect(() => {
    if (!pendingAnchor) return;
    const target = pendingAnchor;
    setPendingAnchor(null);
    requestAnimationFrame(() => {
      const el = document.getElementById(target);
      if (!el) return;
      el.scrollIntoView({ block: 'start' });
      el.focus({ preventScroll: true });
      setFlashId(target);
    });
  }, [pendingAnchor, activeKey]);

  useEffect(() => {
    if (!flashId) return;
    const timer = setTimeout(() => setFlashId(null), 1800);
    return () => clearTimeout(timer);
  }, [flashId]);

  // 懒加载图片撑高页面时二次校正锚点位置；用户主动滚动立即释放
  useEffect(() => {
    if (!flashId) return;
    const el = document.getElementById(flashId);
    if (!el) return;
    const root = el.parentElement ?? el;
    const onImgLoad = (e: Event) => {
      if ((e.target as HTMLElement).tagName === 'IMG') el.scrollIntoView({ block: 'start' });
    };
    const stop = () => root.removeEventListener('load', onImgLoad, true);
    root.addEventListener('load', onImgLoad, true);
    window.addEventListener('wheel', stop, { passive: true, once: true });
    window.addEventListener('touchmove', stop, { passive: true, once: true });
    return () => {
      stop();
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchmove', stop);
    };
  }, [flashId]);

  // 右侧小节目录 Scrollspy：原生 CSS scroll-target-group 同步 aria-current，不支持的浏览器使用 IntersectionObserver 兜底
  useEffect(() => {
    if (q) return;
    const nav = tocNavRef.current;
    if (!nav) return;
    const links = Array.from(nav.querySelectorAll<HTMLAnchorElement>('a[href^="#"]'));
    if (links.length === 0) return;

    const supportsNative =
      typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('scroll-target-group: auto');

    if (supportsNative) {
      const syncAria = () => {
        const currentLink = nav.querySelector('a:target-current');
        for (const link of links) {
          link.setAttribute('aria-current', link === currentLink ? 'true' : 'false');
        }
      };
      syncAria();
      document.addEventListener('scrollend', syncAria);
      return () => document.removeEventListener('scrollend', syncAria);
    }

    const sections = links
      .map((l) => document.getElementById(l.getAttribute('href')!.slice(1)))
      .filter((el): el is HTMLElement => el !== null);
    if (sections.length === 0) return;

    const setActive = (id: string) => {
      for (const link of links) {
        const isActive = link.getAttribute('href') === `#${id}`;
        link.classList.toggle('target-current', isActive);
        link.setAttribute('aria-current', isActive ? 'true' : 'false');
      }
    };
    setActive(sections[0].id);

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((e) => e.isIntersecting);
        if (visible?.target.id) setActive(visible.target.id);
      },
      { rootMargin: '-18% 0px -68% 0px', threshold: 0 },
    );
    for (const s of sections) observer.observe(s);
    return () => observer.disconnect();
  }, [activeKey, q]);

  const copyText = async (id: string, value: string, successMsg: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      toast.success(successMsg);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  const shareSectionLink = (chapterKey: string, sectionId: string) => {
    const url = new URL(window.location.href);
    url.pathname = '/help';
    url.searchParams.set('chapter', chapterKey);
    url.searchParams.set('section', sectionId);
    url.hash = '';
    void copyText(`link-${chapterKey}-${sectionId}`, url.toString(), '已复制本节直达链接');
  };

  return (
    <div className="space-y-5 pb-6">
      {/* 页头：克制清晰，信息密度聚焦 */}
      <header className="flex flex-col gap-2 border-b pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <BookOpen className="size-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">帮助中心与操作手册</h1>
            <p className="mt-0.5 text-xs text-muted-foreground sm:text-sm">
              按筹备全流程与角色场景编排 · 共 {HELP_CHAPTERS.length} 章 · 支持多词检索与小节链接分享
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <Badge variant="outline" className="font-normal">
            按 / 快速搜索
          </Badge>
          <Badge variant="outline" className="font-normal">
            点击截图可放大
          </Badge>
        </div>
      </header>

      {/* 单行紧凑搜索与移动端章节选择栏（保留 data-tour 供引导导览定位） */}
      <div
        className="sticky top-14 z-30 -mx-4 border-b bg-background/95 px-4 py-2.5 backdrop-blur md:static md:mx-0 md:border-b-0 md:bg-transparent md:p-0 md:backdrop-blur-none"
        data-tour="docs-content"
      >
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={inputRef}
              type="text"
              role="searchbox"
              inputMode="search"
              placeholder="搜索功能、场景或 QQ 指令，支持多词如「财务 对账单」「舞台 催补」…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
              aria-label="搜索帮助文档"
              className="pl-9 pr-9"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
                aria-label="清空搜索"
                className="absolute right-2 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          {/* 移动端分组章节下拉 */}
          <div className="w-40 shrink-0 md:hidden">
            <Select value={activeKey} onValueChange={switchChapter}>
              <SelectTrigger className="w-full" aria-label="选择帮助章节">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {HELP_GROUPS.map((grp) => (
                  <SelectGroup key={grp.key}>
                    <SelectLabel>{grp.label}</SelectLabel>
                    {HELP_CHAPTERS.filter((c) => c.group === grp.key).map((c) => (
                      <SelectItem key={c.key} value={c.key}>
                        {c.title}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* 高频话题直达（桌面端紧凑单条，移动端折叠入角色导览避免占屏） */}
        {!q && (
          <div className="mt-2.5 hidden flex-wrap items-center gap-1.5 md:flex">
            <span className="text-xs text-muted-foreground">高频直达：</span>
            {HELP_QUICK_TOPICS.map((t) => (
              <button
                key={t.label}
                type="button"
                onClick={() => jumpToSection(t.chapterKey, t.sectionId)}
                className="rounded-full border bg-card px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-foreground"
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 按角色 / 场景速查入口（原生 details 折叠：不挤占正文，按需展开） */}
      {!q && (
        <details className="group rounded-xl border bg-card/70 px-4 py-2.5">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium text-foreground select-none">
            <span className="flex items-center gap-2">
              <Compass className="size-4 text-primary" />
              <span>按你的分工快速定位对应章节</span>
              <span className="hidden text-xs font-normal text-muted-foreground sm:inline">
                （主办 / 财务 / 物料 / 舞台策划 / 控台催场 / QQ 协作）
              </span>
            </span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
          </summary>
          <div className="mt-3 grid gap-2 border-t pt-3 sm:grid-cols-2 lg:grid-cols-3">
            {HELP_ROLE_GUIDES.map((item) => (
              <button
                key={item.role}
                type="button"
                onClick={() => jumpToSection(item.chapterKey, item.sectionId)}
                className="flex flex-col items-start rounded-lg border bg-card px-3 py-2.5 text-left transition-colors hover:border-primary/45 hover:bg-accent/50"
              >
                <span className="text-xs font-semibold text-primary">{item.role}</span>
                <span className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{item.desc}</span>
              </button>
            ))}
          </div>
          {/* 移动端同时收纳高频话题 */}
          <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t pt-3 md:hidden">
            <span className="text-xs text-muted-foreground">高频直达：</span>
            {HELP_QUICK_TOPICS.map((t) => (
              <button
                key={t.label}
                type="button"
                onClick={() => jumpToSection(t.chapterKey, t.sectionId)}
                className="rounded-full border bg-card px-2.5 py-1 text-xs text-muted-foreground hover:border-primary/40 hover:text-foreground"
              >
                {t.label}
              </button>
            ))}
          </div>
        </details>
      )}

      {/* 搜索结果态 vs 三栏文档阅读态 */}
      {q ? (
        hits.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
              <Search className="size-8 text-muted-foreground/60" />
              <p className="text-sm font-medium">没有找到同时匹配「{q}」的说明</p>
              <p className="text-xs text-muted-foreground">
                试试精简或更换关键词，例如「对账单」「实付转款」「送印」「免计时」「整理」「复制结构」
              </p>
              <Button variant="outline" size="sm" className="mt-2" onClick={() => setQuery('')}>
                返回章节目录
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>找到 {hits.length} 条相关内容（按匹配度排序），点击直达对应小节</span>
              <button type="button" onClick={() => setQuery('')} className="hover:text-foreground hover:underline">
                退出搜索（Esc）
              </button>
            </div>
            {hits.map((h) => (
              <button
                key={h.anchor}
                type="button"
                onClick={() => jumpFromHit(h)}
                className="block w-full rounded-xl border bg-card px-4 py-3.5 text-left transition-colors hover:border-primary/45 hover:bg-accent/50"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <Badge variant="secondary" className="text-[11px] font-normal">
                    {h.groupLabel}
                  </Badge>
                  <span>{h.chapterTitle}</span>
                </div>
                <div className="mt-1 text-sm font-semibold text-foreground">
                  {h.heading ? (
                    <Highlight text={h.heading} tokens={queryTokens} />
                  ) : (
                    <Highlight text={`${h.chapterTitle}（章节概览）`} tokens={queryTokens} />
                  )}
                </div>
                {h.snippet && (
                  <p className="mt-1 line-clamp-2 text-sm leading-relaxed text-muted-foreground">
                    <Highlight text={h.snippet} tokens={queryTokens} />
                  </p>
                )}
              </button>
            ))}
          </div>
        )
      ) : (
        <div className="flex items-start gap-6 xl:gap-7">
          {/* 左栏：桌面端分组侧边目录（吸顶） */}
          <nav
            aria-label="帮助章节导航"
            className="sticky top-20 hidden max-h-[calc(100dvh-6rem)] w-56 shrink-0 flex-col gap-4 overflow-y-auto pr-1 md:flex"
          >
            {HELP_GROUPS.map((grp) => {
              const items = HELP_CHAPTERS.filter((c) => c.group === grp.key);
              return (
                <div key={grp.key} className="space-y-1">
                  <div className="px-2.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {grp.label}
                  </div>
                  {items.map((c) => {
                    const Icon = ICONS[c.icon];
                    const active = c.key === activeKey;
                    return (
                      <button
                        key={c.key}
                        type="button"
                        onClick={() => switchChapter(c.key)}
                        aria-current={active ? 'page' : undefined}
                        className={cn(
                          'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors',
                          active
                            ? 'bg-primary/10 font-medium text-primary'
                            : 'text-foreground/80 hover:bg-accent hover:text-foreground',
                        )}
                      >
                        <Icon className="size-4 shrink-0" />
                        <span className="truncate">{c.title}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </nav>

          {/* 中栏：正文阅读区 */}
          <article id={current.key} tabIndex={-1} className="min-w-0 flex-1 scroll-mt-32 space-y-5 outline-none md:scroll-mt-20">
            {/* 章节题头卡 */}
            <Card className="overflow-hidden">
              <CardContent className="space-y-3 p-4 sm:p-5">
                <div className="flex items-start gap-3">
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                    <ChapterIcon className="size-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-medium">{currentGroupLabel}</span>
                      {current.audience && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{current.audience}</span>
                        </>
                      )}
                    </div>
                    <h2 className="mt-0.5 text-lg font-semibold tracking-tight sm:text-xl">{current.title}</h2>
                    <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                      <RichText text={current.subtitle} />
                    </p>
                  </div>
                </div>

                {/* 中等及移动屏显示本章小节快跳（xl 宽屏由右侧吸顶 Scrollspy 承担） */}
                {current.sections.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5 border-t pt-3 xl:hidden">
                    <span className="text-xs text-muted-foreground">本章小节：</span>
                    {current.sections.map((sec, i) => (
                      <button
                        key={sec.id}
                        type="button"
                        onClick={() => jumpToSection(current.key, sec.id)}
                        className="rounded-md bg-muted/75 px-2.5 py-1 text-xs text-foreground/85 transition-colors hover:bg-accent hover:text-foreground"
                      >
                        {String(i + 1).padStart(2, '0')} {sec.heading}
                      </button>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* 各小节内容 */}
            {current.sections.map((sec, idx) => {
              const sid = `${current.key}-${sec.id}`;
              const CalloutIcon = sec.callout ? CALLOUT_STYLES[sec.callout.tone].icon : null;
              const linkCopied = copiedId === `link-${sid}`;

              return (
                <section
                  key={sec.id}
                  id={sid}
                  tabIndex={-1}
                  className={cn(
                    'scroll-mt-32 rounded-xl border bg-card p-4 transition-colors outline-none sm:p-5 md:scroll-mt-20',
                    flashId === sid && 'ring-2 ring-primary/50 bg-accent/25',
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span className="font-mono text-xs font-semibold text-primary">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <h3 className="text-base font-semibold tracking-tight">{sec.heading}</h3>
                    </div>
                    <button
                      type="button"
                      onClick={() => shareSectionLink(current.key, sec.id)}
                      title="复制本节直达链接"
                      aria-label={`复制「${sec.heading}」直达链接`}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      {linkCopied ? <Check className="size-3.5 text-success" /> : <Link2 className="size-3.5" />}
                      <span className="hidden sm:inline">{linkCopied ? '已复制' : '分享本节'}</span>
                    </button>
                  </div>

                  {sec.summary && (
                    <p className="mt-1.5 text-sm text-muted-foreground">
                      <RichText text={sec.summary} />
                    </p>
                  )}

                  {sec.paragraphs && sec.paragraphs.length > 0 && (
                    <div className="mt-3 space-y-2.5">
                      {sec.paragraphs.map((p, pi) => (
                        <p key={pi} className="break-words text-sm leading-7 text-foreground/90">
                          <RichText text={p} />
                        </p>
                      ))}
                    </div>
                  )}

                  {sec.steps && sec.steps.length > 0 && (
                    <ol className="mt-3.5 space-y-2.5">
                      {sec.steps.map((step, si) => (
                        <li key={si} className="flex items-start gap-2.5 text-sm leading-7">
                          <span className="mt-1 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                            {si + 1}
                          </span>
                          <span className="min-w-0 flex-1 break-words text-foreground/90">
                            <RichText text={step} />
                          </span>
                        </li>
                      ))}
                    </ol>
                  )}

                  {sec.bullets && sec.bullets.length > 0 && (
                    <ul className="mt-3.5 space-y-2.5">
                      {sec.bullets.map((b, bi) => (
                        <li key={bi} className="flex items-start gap-2.5 text-sm leading-7">
                          <span className="mt-2.5 size-1.5 shrink-0 rounded-full bg-primary" />
                          <span className="min-w-0 flex-1 break-words text-foreground/90">
                            {b.label && <strong className="font-semibold text-foreground">{b.label}：</strong>}
                            <RichText text={b.text} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {/* 可一键复制的指令卡片（QQ 机器人等场景） */}
                  {sec.commands && sec.commands.length > 0 && (
                    <div className="mt-4 space-y-2">
                      {sec.commands.map((item, ci) => {
                        const cid = `cmd-${sid}-${ci}`;
                        const isCopied = copiedId === cid;
                        return (
                          <div
                            key={ci}
                            className="flex flex-col gap-2 rounded-lg border bg-muted/35 p-3 sm:flex-row sm:items-start sm:justify-between"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="inline-flex items-center gap-1.5 rounded bg-card px-2 py-0.5 font-mono text-xs font-semibold text-foreground border">
                                  <Terminal className="size-3 text-primary" />
                                  {item.cmd}
                                </span>
                                {item.scope && (
                                  <Badge variant="secondary" className="text-[11px] font-normal">
                                    {item.scope}
                                  </Badge>
                                )}
                              </div>
                              <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                                <RichText text={item.desc} />
                              </p>
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void copyText(cid, item.cmd, `已复制指令「${item.cmd}」`)}
                              className="h-8 shrink-0 self-start text-xs"
                            >
                              {isCopied ? (
                                <>
                                  <Check className="mr-1 size-3.5 text-success" />
                                  已复制
                                </>
                              ) : (
                                <>
                                  <Copy className="mr-1 size-3.5" />
                                  复制指令
                                </>
                              )}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* 容器查询响应式表格（宽容器标准语义表，窄容器自动堆叠卡片） */}
                  {sec.table && (
                    <div
                      tabIndex={0}
                      role="region"
                      aria-label={sec.table.caption ?? `${sec.heading} 说明表`}
                      className="docs-table-wrap mt-4"
                    >
                      <table>
                        {sec.table.caption && <caption className="sr-only">{sec.table.caption}</caption>}
                        <thead>
                          <tr>
                            {sec.table.headers.map((th, ti) => (
                              <th key={ti} scope="col">
                                {th}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {sec.table.rows.map((row, ri) => (
                            <tr key={ri}>
                              {row.map((cell, ci) =>
                                ci === 0 ? (
                                  <th key={ci} scope="row">
                                    <RichText text={cell} />
                                  </th>
                                ) : (
                                  <td key={ci} data-label={sec.table!.headers[ci]}>
                                    <RichText text={cell} />
                                  </td>
                                ),
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {sec.callout && CalloutIcon && (
                    <div
                      className={cn(
                        'mt-4 flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-sm leading-relaxed',
                        CALLOUT_STYLES[sec.callout.tone].box,
                      )}
                    >
                      <CalloutIcon
                        className={cn('mt-0.5 size-4 shrink-0', CALLOUT_STYLES[sec.callout.tone].iconCls)}
                      />
                      <div className="min-w-0 flex-1 space-y-0.5 break-words">
                        {sec.callout.title && (
                          <div className="font-semibold text-foreground">{sec.callout.title}</div>
                        )}
                        <div className="text-foreground/85">
                          <RichText text={sec.callout.text} />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* 次级常见问题：原生 details 按需展开，保持阅读界面清爽且可被 Ctrl+F 检索 */}
                  {sec.faqs && sec.faqs.length > 0 && (
                    <div className="mt-4 space-y-2">
                      {sec.faqs.map((faq, fi) => (
                        <details key={fi} className="group rounded-lg border bg-muted/25 px-3.5 py-2.5">
                          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium text-foreground select-none">
                            <span className="flex items-center gap-2">
                              <HelpCircle className="size-4 shrink-0 text-primary" />
                              <span>{faq.q}</span>
                            </span>
                            <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
                          </summary>
                          <p className="mt-2 border-t pt-2 text-sm leading-relaxed text-muted-foreground">
                            <RichText text={faq.a} />
                          </p>
                        </details>
                      ))}
                    </div>
                  )}

                  {sec.image && (
                    <button
                      type="button"
                      onClick={() => setZoomImage(sec.image!)}
                      className="group mt-4 block w-full cursor-zoom-in rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={`放大查看：${sec.image.alt}`}
                    >
                      <figure className="overflow-hidden rounded-lg border bg-muted/20">
                        <div className="relative">
                          <img src={sec.image.src} alt={sec.image.alt} loading="lazy" className="w-full" />
                          <span className="pointer-events-none absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground shadow-sm backdrop-blur transition-opacity group-hover:text-foreground">
                            <ZoomIn className="size-3.5" />
                            点击放大
                          </span>
                        </div>
                        {sec.image.caption && (
                          <figcaption className="border-t bg-card px-3 py-2 text-xs text-muted-foreground">
                            {sec.image.caption}
                          </figcaption>
                        )}
                      </figure>
                    </button>
                  )}
                </section>
              );
            })}

            {/* 章节底部上一章 / 下一章切换卡 */}
            <div className="grid gap-3 pt-2 sm:grid-cols-2">
              {prevChapter ? (
                <button
                  type="button"
                  onClick={() => switchChapter(prevChapter.key)}
                  className="flex items-center gap-3 rounded-xl border bg-card px-4 py-3 text-left transition-colors hover:border-primary/45 hover:bg-accent/50"
                >
                  <ChevronLeft className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="text-xs text-muted-foreground">上一章</div>
                    <div className="truncate text-sm font-medium text-foreground">{prevChapter.title}</div>
                  </div>
                </button>
              ) : (
                <div className="hidden sm:block" />
              )}

              {nextChapter && (
                <button
                  type="button"
                  onClick={() => switchChapter(nextChapter.key)}
                  className="flex items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3 text-right transition-colors hover:border-primary/45 hover:bg-accent/50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-muted-foreground">下一章</div>
                    <div className="truncate text-sm font-medium text-foreground">{nextChapter.title}</div>
                  </div>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              )}
            </div>
          </article>

          {/* 右栏：xl 宽屏吸顶本章小节目录（原生 scroll-target-group Scrollspy + IntersectionObserver 兜底） */}
          {current.sections.length > 1 && (
            <aside className="sticky top-20 hidden max-h-[calc(100dvh-6rem)] w-52 shrink-0 overflow-y-auto xl:block">
              <div className="mb-2 px-2.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                本章小节
              </div>
              <nav ref={tocNavRef} aria-label="本章小节目录" className="docs-toc-nav space-y-1">
                {current.sections.map((sec, idx) => {
                  const sid = `${current.key}-${sec.id}`;
                  return (
                    <a
                      key={sec.id}
                      href={`#${sid}`}
                      onClick={(e) => {
                        e.preventDefault();
                        jumpToSection(current.key, sec.id);
                      }}
                      className="block rounded-r-md px-2.5 py-1.5 text-xs leading-snug text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                    >
                      <span className="mr-1.5 font-mono text-[11px] opacity-70">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      {sec.heading}
                    </a>
                  );
                })}
              </nav>
            </aside>
          )}
        </div>
      )}

      {/* 截图全屏放大弹窗 */}
      <Dialog open={zoomImage !== null} onOpenChange={(open) => !open && setZoomImage(null)}>
        <DialogContent className="max-h-[92dvh] max-w-5xl overflow-y-auto p-3 sm:p-4">
          <DialogTitle className="text-sm font-medium">{zoomImage?.alt ?? '界面截图预览'}</DialogTitle>
          {zoomImage && (
            <div className="space-y-2">
              <img src={zoomImage.src} alt={zoomImage.alt} className="w-full rounded-md border" />
              {zoomImage.caption && <p className="text-xs text-muted-foreground">{zoomImage.caption}</p>}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
