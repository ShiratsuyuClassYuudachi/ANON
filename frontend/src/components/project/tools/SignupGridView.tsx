import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ExternalLink, PanelRightOpen, Vote } from 'lucide-react';
import type { StageSignupItem } from '../../../types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';

export type GridSortKey = 'code' | 'name' | 'programType' | 'durationMin' | 'status';
export type GridSortDir = 'asc' | 'desc';

interface Props {
  items: StageSignupItem[];
  duplicateIds: Set<string>;
  checked: Set<string>;
  onToggleChecked: (id: string, value: boolean) => void;
  onToggleAllChecked: (value: boolean) => void;
  canManageBatch: boolean;
  canReview: boolean;
  canSeeContacts: boolean;
  canSeeReviews: boolean;
  currentUserId: string | null;
  sortKey: GridSortKey;
  sortDir: GridSortDir;
  onSortChange: (key: GridSortKey) => void;
  onInlineSave: (item: StageSignupItem, patch: Record<string, unknown>) => Promise<boolean>;
  onOpenDetail: (item: StageSignupItem) => void;
  onOpenReview: (item: StageSignupItem) => void;
  highlightedIds?: Set<string>;
}

type EditableField = 'name' | 'programType' | 'durationMin' | 'primaryContactName' | 'primaryContact' | 'note';

const COMPLETENESS_BADGE: Record<StageSignupItem['completeness'], { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' | 'warning-soft' }> = {
  complete: { label: '已齐', variant: 'outline' },
  draft_incomplete: { label: '缺试演片', variant: 'warning-soft' },
  need_fix: { label: '待补改', variant: 'destructive' },
};

function decisionLabel(it: StageSignupItem) {
  if (it.withdrawnAt) return { label: '已退演', variant: 'destructive' as const };
  if (it.status === 'approved') return { label: '录用', variant: 'default' as const };
  if (it.status === 'rejected') return { label: '不通过', variant: 'destructive' as const };
  if (it.isWaitlist) return { label: it.waitlistOrder ? `候补 #${it.waitlistOrder}` : '候补', variant: 'warning-soft' as const };
  return { label: '待审', variant: 'secondary' as const };
}

export default function SignupGridView({
  items,
  duplicateIds,
  checked,
  onToggleChecked,
  onToggleAllChecked,
  canManageBatch,
  canReview,
  canSeeContacts,
  canSeeReviews,
  currentUserId,
  sortKey,
  sortDir,
  onSortChange,
  onInlineSave,
  onOpenDetail,
  onOpenReview,
  highlightedIds,
}: Props) {
  const captionId = useId();
  const [sortStatusText, setSortStatusText] = useState('');
  const [editing, setEditing] = useState<{ itemId: string; field: EditableField; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const tableRef = useRef<HTMLTableElement>(null);

  const editableCols: EditableField[] = canSeeContacts
    ? ['name', 'programType', 'durationMin', 'primaryContactName', 'primaryContact', 'note']
    : ['name', 'programType', 'durationMin', 'primaryContactName', 'note'];

  const allChecked = items.length > 0 && items.every((it) => checked.has(it.id));

  const triggerSort = (key: GridSortKey, label: string) => {
    const nextDir = sortKey === key && sortDir === 'asc' ? 'desc' : 'asc';
    onSortChange(key);
    setSortStatusText(`已按${label}${nextDir === 'asc' ? '升序' : '降序'}排列，共 ${items.length} 条`);
  };

  const renderSortButton = (key: GridSortKey, label: string, compact = false) => {
    const active = sortKey === key;
    const Icon = active ? (sortDir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
    return (
      <button
        type="button"
        aria-description="可排序"
        onClick={() => triggerSort(key, label)}
        className={`flex min-h-9 items-center gap-1 text-left text-xs font-medium outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${compact ? 'rounded px-1.5 py-1 hover:bg-muted' : 'w-full px-3 py-2 hover:bg-muted'} ${active ? 'text-foreground' : 'text-muted-foreground'}`}
      >
        <span className="whitespace-nowrap">{label}</span>
        <Icon className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
      </button>
    );
  };

  const renderSortHeader = (key: GridSortKey, label: string, className = '') => {
    const ariaSort = sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined;
    return (
      <th
        scope="col"
        aria-sort={ariaSort}
        className={`sticky top-0 z-20 whitespace-nowrap border-b bg-background p-0 text-left font-medium ${className}`}
      >
        {renderSortButton(key, label)}
      </th>
    );
  };

  const startEdit = (item: StageSignupItem, field: EditableField) => {
    if (!canManageBatch) return;
    let initial = '';
    if (field === 'name') initial = item.name;
    else if (field === 'programType') initial = item.programType;
    else if (field === 'durationMin') initial = String(item.durationMin);
    else if (field === 'primaryContactName') initial = item.primaryContact.name;
    else if (field === 'primaryContact') initial = item.primaryContact.contact;
    else if (field === 'note') initial = item.note;
    setEditing({ itemId: item.id, field, value: initial });
  };

  const commitEdit = async (item: StageSignupItem) => {
    if (!editing || saving) return;
    const { field, value } = editing;
    const trimmed = value.trim();
    let patch: Record<string, unknown> | null = null;
    if (field === 'name' && trimmed !== item.name) patch = { name: trimmed };
    else if (field === 'programType' && trimmed !== item.programType) patch = { programType: trimmed };
    else if (field === 'durationMin') {
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 1 || n > 1440) {
        setEditing(null);
        return;
      }
      if (n !== item.durationMin) patch = { durationMin: n };
    } else if (field === 'primaryContactName' && trimmed !== item.primaryContact.name) {
      patch = { primaryContact: { name: trimmed, contact: item.primaryContact.contact } };
    } else if (field === 'primaryContact' && trimmed !== item.primaryContact.contact) {
      patch = { primaryContact: { name: item.primaryContact.name, contact: trimmed } };
    } else if (field === 'note' && trimmed !== item.note) {
      patch = { note: trimmed };
    }
    if (!patch) {
      setEditing(null);
      return;
    }
    setSaving(true);
    try {
      const ok = await onInlineSave(item, patch);
      if (ok) setEditing(null);
    } finally {
      setSaving(false);
    }
  };

  const moveFocus = (rowIdx: number, colIdx: number) => {
    const clampedRow = Math.max(0, Math.min(items.length - 1, rowIdx));
    const clampedCol = Math.max(0, Math.min(editableCols.length - 1, colIdx));
    const cell = tableRef.current?.querySelector<HTMLElement>(
      `[data-grid-row="${clampedRow}"][data-grid-col="${clampedCol}"]`,
    );
    cell?.focus();
  };

  const handleCellKeyDown = (e: KeyboardEvent<HTMLElement>, rowIdx: number, colIdx: number, item: StageSignupItem, field: EditableField) => {
    if (editing?.itemId === item.id && editing?.field === field) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveFocus(rowIdx + 1, colIdx);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveFocus(rowIdx - 1, colIdx);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      moveFocus(rowIdx, colIdx + 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      moveFocus(rowIdx, colIdx - 1);
    } else if (e.key === 'Enter' && canManageBatch) {
      e.preventDefault();
      startEdit(item, field);
    }
  };

  const renderEditableCell = (
    item: StageSignupItem,
    rowIdx: number,
    field: EditableField,
    display: string,
    extraClass = '',
  ) => {
    const colIdx = editableCols.indexOf(field);
    const isEditing = editing?.itemId === item.id && editing?.field === field;
    if (isEditing) {
      return (
        <Input
          autoFocus
          type={field === 'durationMin' ? 'number' : 'text'}
          min={field === 'durationMin' ? 1 : undefined}
          max={field === 'durationMin' ? 1440 : undefined}
          className="h-7 w-full scroll-mt-12 scroll-ml-[300px] scroll-mr-[140px] text-sm"
          value={editing.value}
          disabled={saving}
          onChange={(e) => setEditing({ ...editing, value: e.target.value })}
          onBlur={() => void commitEdit(item)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void commitEdit(item);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setEditing(null);
            }
          }}
        />
      );
    }
    return (
      <div
        role={canManageBatch ? 'button' : undefined}
        tabIndex={0}
        data-grid-row={rowIdx}
        data-grid-col={colIdx}
        title={canManageBatch ? `${display || ''}（双击或按 Enter 编辑）`.trim() : display || undefined}
        onDoubleClick={() => startEdit(item, field)}
        onKeyDown={(e) => handleCellKeyDown(e, rowIdx, colIdx, item, field)}
        className={`min-h-6 scroll-mt-12 scroll-ml-[300px] scroll-mr-[140px] rounded px-1 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring ${canManageBatch ? 'cursor-text hover:bg-muted' : ''} ${extraClass}`}
      >
        {display || <span className="text-muted-foreground/60">—</span>}
      </div>
    );
  };

  const nameOrCodeAriaSort =
    sortKey === 'code' || sortKey === 'name' ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined;

  const minWidth = canSeeReviews ? 1276 : 1204;

  return (
    <div className="space-y-1.5">
      <div role="status" className="sr-only">
        {sortStatusText}
      </div>
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="max-h-[70vh] overflow-auto border-y outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <table
          ref={tableRef}
          style={{ width: '100%', minWidth: `${minWidth}px` }}
          className="table-fixed border-separate border-spacing-0 text-sm"
        >
          <caption id={captionId} className="sr-only">
            舞台报名总表，支持按列排序、方向键导航与单元格内联编辑
          </caption>
          <colgroup>
            <col style={{ width: '44px' }} />
            <col style={{ width: '248px' }} />
            <col style={{ width: '80px' }} />
            <col style={{ width: '76px' }} />
            <col style={{ width: '246px' }} />
            <col style={{ width: '76px' }} />
            <col style={{ width: '156px' }} />
            {canSeeReviews && <col style={{ width: '72px' }} />}
            <col />
            <col style={{ width: '160px' }} />
          </colgroup>
          <thead className="sticky top-0 z-20 bg-background">
            <tr>
              <th
                scope="col"
                className="sticky top-0 left-0 z-30 border-b bg-background px-2 py-2 text-center"
              >
                <Checkbox
                  checked={allChecked}
                  onCheckedChange={(v) => onToggleAllChecked(v === true)}
                  aria-label="全选当前列表节目"
                />
              </th>
              <th
                scope="col"
                aria-sort={nameOrCodeAriaSort}
                className="sticky top-0 left-[44px] z-30 border-r border-b bg-background px-2 py-0.5 text-left font-medium shadow-[2px_0_6px_-2px_rgba(0,0,0,0.08)]"
              >
                <div className="flex items-center gap-1">
                  {renderSortButton('code', '编号', true)}
                  <span className="text-xs text-muted-foreground/50">/</span>
                  {renderSortButton('name', '节目名', true)}
                </div>
              </th>
              {renderSortHeader('programType', '类型')}
              {renderSortHeader('durationMin', '时长')}
              {renderSortHeader('status', '状态')}
              <th scope="col" className="sticky top-0 z-20 whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                试演片
              </th>
              <th scope="col" className="sticky top-0 z-20 whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                主要对接人
              </th>
              {canSeeReviews && (
                <th scope="col" className="sticky top-0 z-20 whitespace-nowrap border-b bg-background px-2 py-2 text-left text-xs font-medium text-muted-foreground">
                  票数
                </th>
              )}
              <th scope="col" className="sticky top-0 z-20 whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                备注
              </th>
              <th
                scope="col"
                className="sticky top-0 right-0 z-30 whitespace-nowrap border-l border-b bg-background px-3 py-2 text-right text-xs font-medium text-muted-foreground shadow-[-2px_0_6px_-2px_rgba(0,0,0,0.08)]"
              >
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((it, rowIdx) => {
              const comp = COMPLETENESS_BADGE[it.completeness] ?? COMPLETENESS_BADGE.draft_incomplete;
              const dec = decisionLabel(it);
              const summary = it.activeReviewSummary;
              const activeReviews = it.reviews.filter((r) => !r.archived);
              const approveVotes = summary ? summary.approveCount : activeReviews.filter((r) => r.decision === 'approve').length;
              const rejectVotes = summary ? summary.rejectCount : activeReviews.filter((r) => r.decision === 'reject').length;
              const myVoted = !!currentUserId && activeReviews.some((r) => r.userId === currentUserId);
              const isDup = duplicateIds.has(it.id);
              const isHighlighted = highlightedIds?.has(it.id) ?? false;

              return (
                <tr
                  key={it.id}
                  data-signup-row={it.id}
                  className={`group ${isHighlighted ? 'bg-[color-mix(in_oklab,var(--warning)_14%,var(--background))]' : 'bg-background hover:bg-muted'}`}
                >
                  <td className={`sticky left-0 z-10 border-b px-2 py-2.5 text-center ${isHighlighted ? 'bg-[color-mix(in_oklab,var(--warning)_14%,var(--background))]' : 'bg-background group-hover:bg-muted'}`}>
                    <Checkbox
                      checked={checked.has(it.id)}
                      onCheckedChange={(v) => onToggleChecked(it.id, v === true)}
                      aria-label={`选择 ${it.code || ''} ${it.name}`}
                    />
                  </td>
                  <th
                    scope="row"
                    className={`sticky left-[44px] z-10 border-r border-b px-2 py-2 text-left font-normal shadow-[2px_0_6px_-2px_rgba(0,0,0,0.08)] ${isHighlighted ? 'bg-[color-mix(in_oklab,var(--warning)_14%,var(--background))]' : 'bg-background group-hover:bg-muted'}`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {it.code || '待编'}
                      </span>
                      <div className="min-w-0 flex-1 font-medium">
                        {renderEditableCell(it, rowIdx, 'name', it.name, 'truncate')}
                      </div>
                      {isDup && (
                        <Badge variant="warning-soft" className="shrink-0 whitespace-nowrap">
                          撞名
                        </Badge>
                      )}
                    </div>
                  </th>
                  <td className="border-b px-2 py-2">
                    {renderEditableCell(it, rowIdx, 'programType', it.programType, 'truncate')}
                  </td>
                  <td className="border-b px-2 py-2 tabular-nums">
                    {renderEditableCell(it, rowIdx, 'durationMin', `${it.durationMin} 分`, 'whitespace-nowrap')}
                  </td>
                  <td className="border-b px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant={dec.variant} className="shrink-0 whitespace-nowrap">
                        {dec.label}
                      </Badge>
                      <Badge variant={comp.variant} className="shrink-0 whitespace-nowrap">
                        {comp.label}
                      </Badge>
                      {it.needsReapproval && (
                        <Badge variant="warning-soft" className="shrink-0 whitespace-nowrap">
                          待复核
                        </Badge>
                      )}
                      {it.status === 'approved' && !it.withdrawnAt && it.deliverableSummary && (
                        it.deliverableSummary.failedCount > 0 ? (
                          <Badge variant="destructive" className="shrink-0 whitespace-nowrap">
                            正式件失败 {it.deliverableSummary.failedCount}
                          </Badge>
                        ) : it.deliverableSummary.state === 'ready' ? (
                          <Badge variant="success" className="shrink-0 whitespace-nowrap">
                            正式件齐
                          </Badge>
                        ) : it.deliverableSummary.missingCount > 0 ? (
                          <Badge variant="warning-soft" className="shrink-0 whitespace-nowrap">
                            缺正式件 {it.deliverableSummary.missingCount}
                          </Badge>
                        ) : it.deliverableSummary.pendingCheckCount > 0 ? (
                          <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                            待试播 {it.deliverableSummary.pendingCheckCount}
                          </Badge>
                        ) : null
                      )}
                      {it.syncSummary?.state === 'diff_pending' && (
                        <Badge variant="warning-soft" className="shrink-0 whitespace-nowrap">
                          同步有差异
                        </Badge>
                      )}
                      {it.syncSummary?.state === 'synced' && (
                        <Badge variant="outline" className="shrink-0 whitespace-nowrap">
                          已排
                        </Badge>
                      )}
                    </div>
                  </td>
                  <td className="whitespace-nowrap border-b px-3 py-2 text-xs">
                    {it.latestAudition?.kind === 'file' ? (
                      <button
                        type="button"
                        onClick={() => onOpenDetail(it)}
                        className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-primary hover:underline"
                      >
                        已上传 v{it.latestAudition.version}
                      </button>
                    ) : it.auditionUrl || it.latestAudition?.externalUrl ? (
                      <a
                        href={it.latestAudition?.externalUrl || it.auditionUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 whitespace-nowrap text-primary hover:underline"
                      >
                        <ExternalLink className="size-3 shrink-0" /> 查看
                      </a>
                    ) : (
                      <span className="text-muted-foreground">未提交</span>
                    )}
                  </td>
                  <td className="border-b px-2 py-1.5">
                    <div className="min-w-0 space-y-0.5">
                      {renderEditableCell(it, rowIdx, 'primaryContactName', it.primaryContact.name, 'truncate text-sm')}
                      {canSeeContacts && (
                        renderEditableCell(it, rowIdx, 'primaryContact', it.primaryContact.contact, 'truncate font-mono text-[11px] text-muted-foreground')
                      )}
                    </div>
                  </td>
                  {canSeeReviews && (
                    <td className="whitespace-nowrap border-b px-2 py-2 text-xs tabular-nums">
                      {summary?.needsReReview ? (
                        <span className="text-warning">
                          待复核（0 / 旧{summary.archivedCount}）
                        </span>
                      ) : activeReviews.length > 0 ? (
                        <span>
                          <span className="text-success">+{approveVotes}</span>
                          {' / '}
                          <span className="text-destructive">-{rejectVotes}</span>
                          {(summary?.archivedCount ?? 0) > 0 && (
                            <span className="ml-1 text-[10px] text-muted-foreground">旧{summary!.archivedCount}</span>
                          )}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">暂无</span>
                      )}
                    </td>
                  )}
                  <td className="border-b px-2 py-2 text-xs text-muted-foreground">
                    {renderEditableCell(it, rowIdx, 'note', it.note, 'truncate')}
                  </td>
                  <td className={`sticky right-0 z-10 whitespace-nowrap border-l border-b px-2 py-2 text-right shadow-[-2px_0_6px_-2px_rgba(0,0,0,0.08)] ${isHighlighted ? 'bg-[color-mix(in_oklab,var(--warning)_14%,var(--background))]' : 'bg-background group-hover:bg-muted'}`}>
                    <div className="inline-flex items-center gap-1">
                      {canReview && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() => onOpenReview(it)}
                        >
                          <Vote className="size-3.5" /> {myVoted ? '改投' : '投票'}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => onOpenDetail(it)}
                      >
                        <PanelRightOpen className="size-3.5" /> 详情
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {canManageBatch && (
        <p className="text-xs text-muted-foreground">
          提示：方向键在单元格间移动，双击或按 Enter 直接内联编辑；在页面空白处粘贴 Excel/WPS 表格可直达导入预览。
        </p>
      )}
    </div>
  );
}
