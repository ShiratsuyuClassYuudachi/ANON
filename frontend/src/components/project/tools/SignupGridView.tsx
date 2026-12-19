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
  if (it.isWaitlist) return { label: '候补', variant: 'warning-soft' as const };
  return { label: '待审', variant: 'secondary' as const };
}

function nextActionLabel(it: StageSignupItem) {
  if (it.withdrawnAt) return '已撤回';
  if (it.completeness === 'need_fix') return '催补审核片';
  if (it.completeness === 'draft_incomplete') return '补试演片';
  if (it.status === 'approved') return '待排期/收件';
  if (it.isWaitlist) return '等待空位';
  if (it.status === 'rejected') return '已归档';
  return '待审片拍板';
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

  const renderSortHeader = (key: GridSortKey, label: string, className = '') => {
    const active = sortKey === key;
    const ariaSort = active ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined;
    const Icon = active ? (sortDir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
    return (
      <th
        scope="col"
        aria-sort={ariaSort}
        className={`whitespace-nowrap border-b bg-background p-0 text-left font-medium text-muted-foreground ${className}`}
      >
        <button
          type="button"
          aria-description="可排序"
          onClick={() => triggerSort(key, label)}
          className="flex min-h-10 w-full items-center gap-1 px-3 py-2 text-left text-xs font-medium outline-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span>{label}</span>
          <Icon className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
        </button>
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
        <div className="min-w-28">
          <Input
            autoFocus
            type={field === 'durationMin' ? 'number' : 'text'}
            min={field === 'durationMin' ? 1 : undefined}
            max={field === 'durationMin' ? 1440 : undefined}
            className="h-8 text-sm"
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
        </div>
      );
    }
    return (
      <div
        role={canManageBatch ? 'button' : undefined}
        tabIndex={0}
        data-grid-row={rowIdx}
        data-grid-col={colIdx}
        title={canManageBatch ? '双击或按 Enter 编辑，方向键切换单元格' : undefined}
        onDoubleClick={() => startEdit(item, field)}
        onKeyDown={(e) => handleCellKeyDown(e, rowIdx, colIdx, item, field)}
        className={`min-h-7 rounded px-1 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring ${canManageBatch ? 'cursor-text hover:bg-muted/60' : ''} ${extraClass}`}
      >
        {display || <span className="text-muted-foreground/60">—</span>}
      </div>
    );
  };

  return (
    <div className="space-y-1.5">
      <div role="status" className="sr-only">
        {sortStatusText}
      </div>
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="max-h-[70vh] overflow-auto rounded-lg border outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <table ref={tableRef} className="w-full min-w-[1040px] border-separate border-spacing-0 text-sm">
          <caption id={captionId} className="sr-only">
            舞台报名总表，支持按列排序、方向键导航与单元格内联编辑
          </caption>
          <thead className="sticky top-0 z-20 bg-background">
            <tr>
              <th
                scope="col"
                className="sticky left-0 z-30 w-10 border-b bg-background px-2 py-2 text-center"
              >
                <Checkbox
                  checked={allChecked}
                  onCheckedChange={(v) => onToggleAllChecked(v === true)}
                  aria-label="全选当前列表节目"
                />
              </th>
              {renderSortHeader('code', '编号', 'sticky left-10 z-30 w-20 bg-background')}
              {renderSortHeader('name', '节目名', 'sticky left-[120px] z-30 min-w-44 bg-background border-r')}
              {renderSortHeader('programType', '类型', 'w-20')}
              {renderSortHeader('durationMin', '时长', 'w-20')}
              <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                报名完整度
              </th>
              {renderSortHeader('status', '录用状态', 'w-24')}
              <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                正式件 / 排期
              </th>
              <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                主要对接人
              </th>
              {canSeeContacts && (
                <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                  联系方式
                </th>
              )}
              <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                试演片
              </th>
              {canSeeReviews && (
                <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                  评议票数
                </th>
              )}
              <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                备注 / 下一步
              </th>
              <th scope="col" className="whitespace-nowrap border-b bg-background px-3 py-2 text-right text-xs font-medium text-muted-foreground">
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((it, rowIdx) => {
              const comp = COMPLETENESS_BADGE[it.completeness] ?? COMPLETENESS_BADGE.draft_incomplete;
              const dec = decisionLabel(it);
              const approveVotes = it.reviews.filter((r) => r.decision === 'approve').length;
              const rejectVotes = it.reviews.filter((r) => r.decision === 'reject').length;
              const myVoted = !!currentUserId && it.reviews.some((r) => r.userId === currentUserId);
              const isDup = duplicateIds.has(it.id);

              return (
                <tr key={it.id} className="group hover:bg-muted/30">
                  <td className="sticky left-0 z-10 border-b bg-background px-2 py-2.5 text-center group-hover:bg-muted/30">
                    <Checkbox
                      checked={checked.has(it.id)}
                      onCheckedChange={(v) => onToggleChecked(it.id, v === true)}
                      aria-label={`选择 ${it.code || ''} ${it.name}`}
                    />
                  </td>
                  <th
                    scope="row"
                    className="sticky left-10 z-10 whitespace-nowrap border-b bg-background px-3 py-2.5 text-left font-mono text-xs font-medium text-muted-foreground group-hover:bg-muted/30"
                  >
                    {it.code || '待编'}
                  </th>
                  <td className="sticky left-[120px] z-10 min-w-44 max-w-60 border-r border-b bg-background px-2 py-2 font-medium group-hover:bg-muted/30">
                    <div className="flex items-center gap-1.5">
                      <div className="min-w-0 flex-1">
                        {renderEditableCell(it, rowIdx, 'name', it.name, 'truncate')}
                      </div>
                      {isDup && (
                        <Badge variant="warning-soft" className="shrink-0">
                          撞名
                        </Badge>
                      )}
                    </div>
                  </td>
                  <td className="whitespace-nowrap border-b px-2 py-2">
                    {renderEditableCell(it, rowIdx, 'programType', it.programType)}
                  </td>
                  <td className="whitespace-nowrap border-b px-2 py-2 tabular-nums">
                    {renderEditableCell(it, rowIdx, 'durationMin', `${it.durationMin} 分`)}
                  </td>
                  <td className="whitespace-nowrap border-b px-3 py-2.5">
                    <Badge variant={comp.variant}>{comp.label}</Badge>
                  </td>
                  <td className="whitespace-nowrap border-b px-3 py-2.5">
                    <Badge variant={dec.variant}>{dec.label}</Badge>
                  </td>
                  <td className="whitespace-nowrap border-b px-3 py-2.5 text-xs text-muted-foreground">
                    <span>{it.status === 'approved' && !it.withdrawnAt ? '待收' : '未开放'}</span>
                    <span className="mx-1">·</span>
                    <span>未排</span>
                  </td>
                  <td className="whitespace-nowrap border-b px-2 py-2">
                    {renderEditableCell(it, rowIdx, 'primaryContactName', it.primaryContact.name)}
                  </td>
                  {canSeeContacts && (
                    <td className="whitespace-nowrap border-b px-2 py-2">
                      {renderEditableCell(it, rowIdx, 'primaryContact', it.primaryContact.contact, 'font-mono text-xs')}
                    </td>
                  )}
                  <td className="whitespace-nowrap border-b px-3 py-2.5 text-xs">
                    {it.auditionUrl ? (
                      <a
                        href={it.auditionUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                      >
                        <ExternalLink className="size-3" /> 查看
                      </a>
                    ) : (
                      <span className="text-muted-foreground">未提交</span>
                    )}
                  </td>
                  {canSeeReviews && (
                    <td className="whitespace-nowrap border-b px-3 py-2.5 text-xs tabular-nums">
                      {it.reviews.length > 0 ? (
                        <span>
                          <span className="text-success">+{approveVotes}</span>
                          {' / '}
                          <span className="text-destructive">-{rejectVotes}</span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">暂无</span>
                      )}
                    </td>
                  )}
                  <td className="max-w-52 border-b px-2 py-2 text-xs">
                    {renderEditableCell(it, rowIdx, 'note', it.note, 'truncate')}
                    <p className="px-1 text-[11px] text-muted-foreground">{nextActionLabel(it)}</p>
                  </td>
                  <td className="whitespace-nowrap border-b px-3 py-2 text-right">
                    <div className="inline-flex items-center gap-1">
                      {canReview && (
                        <Button variant="outline" size="sm" onClick={() => onOpenReview(it)}>
                          <Vote className="size-3.5" /> {myVoted ? '改投' : '投票'}
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" onClick={() => onOpenDetail(it)}>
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
          提示：方向键可在单元格间移动，双击或按 Enter 直接内联编辑；在页面空白处粘贴 Excel/WPS 表格可直达导入预览。
        </p>
      )}
    </div>
  );
}
