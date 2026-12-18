import { Router } from 'express';
import { authRequired } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { upload } from '../middleware/upload';
import { File } from '../models/File';
import { Todo, type TodoDoc } from '../models/Todo';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { logActivity } from '../services/activity';
import { notify } from '../services/notifications';
import { persistUploads } from '../services/storage';
import { applyTemplate, buildTemplate } from '../services/template';
import { assertAssigneesAreMembers, createTodo, todoAssignBody, todoLink } from '../services/todos';
import { loadProjectPeople, parseAssigneeIds, assertExternalAssignees, type ProjectPeople } from '../services/projectPeople';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      todo?: TodoDoc;
    }
  }
}

export const todosRouter = Router({ mergeParams: true });
todosRouter.use(authRequired, loadMembership);

const SORTS: Record<string, string> = { dueAt: 'dueAt', nodeAt: 'nodeAt', createdAt: 'createdAt' };

async function todoJson(t: TodoDoc, directory?: ProjectPeople) {
  const people = directory ?? await loadProjectPeople(t.projectId);
  const assigned = people.todoUserIds(t);
  const userIds = new Set<string>(assigned);
  const fileIds = new Set<string>(t.attachments.map((id) => id.toString()));
  for (const u of t.updates) {
    userIds.add(u.createdBy.toString());
    for (const id of u.attachments) fileIds.add(id.toString());
  }
  const [users, files] = await Promise.all([
    User.find({ ...ACTIVE_USER_FILTER, _id: { $in: [...userIds] } }).lean(),
    File.find({ _id: { $in: [...fileIds] } }).lean(),
  ]);
  const userMap = new Map(users.map((u) => [u._id.toString(), u.name]));
  const fileMap = new Map(files.map((f) => [f._id.toString(), { id: f._id.toString(), filename: f.filename }]));
  return {
    id: t._id.toString(),
    title: t.title,
    category: t.category,
    externalAssignees: people.todoExternalIds(t).map((id) => ({ externalMemberId: id, name: people.externals.get(id)?.name ?? '未知', archivedAt: people.externals.get(id)?.archivedAt?.toISOString() ?? null })),
    assignees: assigned
      .map((id) => ({ userId: id.toString(), name: userMap.get(id.toString()) ?? '' }))
      .filter((a) => !!a.name),
    nodeAt: t.nodeAt ?? null,
    dueAt: t.dueAt ?? null,
    remindAt: t.remindAt ?? null,
    status: t.status,
    note: t.note,
    createdBy: t.createdBy.toString(),
    createdAt: (t as unknown as { createdAt: Date }).createdAt,
    completedAt: t.completedAt ?? null,
    completedBy: t.completedBy?.toString() ?? null,
    completionNote: t.completionNote ?? null,
    attachments: t.attachments
      .map((id) => fileMap.get(id.toString()))
      .filter((x): x is { id: string; filename: string } => !!x),
    updates: t.updates.map((u) => ({
      note: u.note,
      createdBy: u.createdBy.toString(),
      createdByName: userMap.get(u.createdBy.toString()) ?? '',
      createdAt: u.createdAt,
      attachments: u.attachments
        .map((id) => fileMap.get(id.toString()))
        .filter((x): x is { id: string; filename: string } => !!x),
    })),
  };
}

function parseDate(v: unknown): Date | undefined {
  if (!v) return undefined;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new AppError(400, 'bad_request', '时间格式无效');
  return d;
}

todosRouter.get(
  '/',
  ah(async (req, res) => {
    const { category, assignee, status, sort, order } = req.query;
    const filter: Record<string, unknown> = { projectId: req.project!._id };
    if (category) filter.category = String(category);
    const people = await loadProjectPeople(req.project!._id);
    if (assignee) Object.assign(filter, people.todoFilter(String(assignee)));
    if (req.query.externalAssignee) {
      const id = String(req.query.externalAssignee);
      if (!people.externals.has(id)) throw new AppError(400, 'bad_request', '成员不存在');
      if (assignee) throw new AppError(400, 'bad_request', '负责人筛选不能同时指定两种身份');
      const linked = people.links.get(id);
      Object.assign(filter, linked ? people.todoFilter(linked) : { externalAssigneeIds: id });
    }
    if (status === 'open' || status === 'done') filter.status = status;
    const sortField = SORTS[String(sort)] ?? 'createdAt';
    const dir = order === 'asc' ? 1 : -1;
    const todos = await Todo.find(filter).sort({ [sortField]: dir, _id: dir });
    res.json({ todos: await Promise.all(todos.map((t) => todoJson(t, people))) });
  }),
);

todosRouter.post(
  '/',
  ...requirePermission('todo:create'),
  ah(async (req, res) => {
    const { title, category, assigneeIds, nodeAt, dueAt, remindAt, note } = req.body ?? {};
    if (!title || !String(title).trim()) throw new AppError(400, 'bad_request', '标题必填');
    const todo = await createTodo({
      projectId: req.project!._id,
      title: String(title).trim(),
      category: String(category ?? ''),
      assigneeIds: assigneeIds === undefined ? [] : parseAssigneeIds(assigneeIds, 'assigneeIds'),
      externalAssigneeIds: req.body.externalAssigneeIds === undefined ? [] : parseAssigneeIds(req.body.externalAssigneeIds),
      nodeAt: parseDate(nodeAt),
      dueAt: parseDate(dueAt),
      remindAt: parseDate(remindAt),
      note: String(note ?? ''),
      createdBy: req.userId!,
      actorName: req.user!.name,
    });
    res.status(201).json({ todo: await todoJson(todo) });
  }),
);

todosRouter.get(
  '/template/export',
  ah(async (req, res) => {
    const todos = await Todo.find({ projectId: req.project!._id }).sort({ createdAt: 1 });
    res.json(buildTemplate(req.project!, todos));
  }),
);

todosRouter.post(
  '/template/import',
  ...requirePermission('todo:manage'),
  ah(async (req, res) => {
    const { template, anchor, date } = req.body ?? {};
    if (!template || !Array.isArray(template.todos)) {
      throw new AppError(400, 'bad_request', '模板格式无效');
    }
    if (anchor !== 'start' && anchor !== 'end') {
      throw new AppError(400, 'bad_request', 'anchor 必须是 start 或 end');
    }
    const anchorDate = new Date(String(date ?? ''));
    if (Number.isNaN(anchorDate.getTime())) throw new AppError(400, 'bad_request', '锚定日期无效');
    const items = applyTemplate(template, anchorDate);
    await Todo.insertMany(
      items.map((it) => ({ ...it, projectId: req.project!._id, createdBy: req.userId })),
    );
    res.status(201).json({ created: items.length });
  }),
);

todosRouter.patch(
  '/:todoId',
  ...requirePermission('todo:manage'),
  ah(async (req, res) => {
    const todo = await Todo.findOne({ _id: req.params.todoId, projectId: req.project!._id });
    if (!todo) throw new AppError(404, 'not_found', '待办不存在');
    const { title, category, assigneeIds, nodeAt, dueAt, remindAt, note, status } = req.body ?? {};
    if (title !== undefined) todo.title = String(title).trim();
    if (category !== undefined) todo.category = String(category);
    if (note !== undefined) todo.note = String(note);
    if (nodeAt !== undefined) todo.nodeAt = parseDate(nodeAt);
    if (dueAt !== undefined) todo.dueAt = parseDate(dueAt);
    if (remindAt !== undefined) todo.remindAt = parseDate(remindAt);
    if (status !== undefined) {
      if (status !== 'open' && status !== 'done') throw new AppError(400, 'bad_request', 'status 无效');
      todo.status = status;
      if (status === 'open') {
        todo.completedAt = undefined;
        todo.completedBy = undefined;
      }
    }
    let assignedAdded: string[] = [];
    const people = await loadProjectPeople(req.project!._id);
    const oldExternalIds = (todo.externalAssigneeIds ?? []).map(String);
    people.normalizeTodo(todo);
    if (req.body.externalAssigneeIds !== undefined) {
      const ids = parseAssigneeIds(req.body.externalAssigneeIds);
      await assertExternalAssignees(req.project!._id, ids, oldExternalIds);
      todo.externalAssigneeIds = ids as never;
    }
    if (assigneeIds !== undefined) {
      const assignees = parseAssigneeIds(assigneeIds, 'assigneeIds');
      await assertAssigneesAreMembers(req.project!._id, assignees);
      const added = assignees.filter((id) => !todo.assigneeIds.some((x) => x.toString() === id));
      todo.assigneeIds = assignees as never;
      assignedAdded = added;
    }
    people.normalizeTodo(todo);
    await todo.save();
    if (assignedAdded.length) notify({ projectId: req.project!._id, type: 'todo:assigned', title: `你被设为待办负责人：${todo.title}`, body: todoAssignBody(todo), link: todoLink(req.project!._id), metadata: { todoId: String(todo._id) }, recipients: assignedAdded, actorId: req.userId! });
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'todo:update', message: `${req.user!.name}修改了待办「${todo.title}」`, sourceType: 'todo', sourceId: todo._id });
    res.json({ todo: await todoJson(todo) });
  }),
);

todosRouter.delete(
  '/:todoId',
  ...requirePermission('todo:manage'),
  ah(async (req, res) => {
    const todo = await Todo.findOne({ _id: req.params.todoId, projectId: req.project!._id });
    const title = todo?.title ?? '';
    const r = await Todo.deleteOne({ _id: req.params.todoId, projectId: req.project!._id });
    if (!r.deletedCount) throw new AppError(404, 'not_found', '待办不存在');
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'todo:delete', message: `${req.user!.name}删除了待办「${title}」`, sourceType: 'todo' });
    res.json({ ok: true });
  }),
);

const loadActionableTodo = ah(async (req, _res, next) => {
  const todo = await Todo.findOne({ _id: req.params.todoId, projectId: req.project!._id });
  if (!todo) throw new AppError(404, 'not_found', '待办不存在');
  const perms = req.myPermissions!;
  const people = await loadProjectPeople(req.project!._id);
  const isAssignee = people.todoUserIds(todo).includes(req.userId!);
  const allowed =
    perms.has('project:manage') || perms.has('todo:manage') || (isAssignee && perms.has('todo:complete'));
  if (!allowed) throw new AppError(403, 'forbidden', '没有权限完成该待办');
  if (todo.status === 'done') throw new AppError(409, 'already_done', '待办已完成');
  req.todo = todo;
  next();
});

todosRouter.post(
  '/:todoId/updates',
  loadActionableTodo,
  upload.array('files', 10),
  ah(async (req, res) => {
    const todo = req.todo!;
    const note = String(req.body?.note ?? '').trim();
    const uploaded = (req.files as Express.Multer.File[]) ?? [];
    if (!note && uploaded.length === 0) throw new AppError(400, 'bad_request', '进度内容不能为空');
    const fileDocs = await persistUploads(uploaded, req.project!._id, req.userId);
    todo.updates.push({
      note,
      attachments: fileDocs.map((f) => f._id),
      createdBy: req.userId as never,
      createdAt: new Date(),
    });
    await todo.save();
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'todo:progress', message: `${req.user!.name}提交了待办「${todo.title}」的进度`, sourceType: 'todo', sourceId: todo._id });
    const people = await loadProjectPeople(req.project!._id);
    const others = people.todoUserIds(todo).filter((id) => id !== req.userId);
    if (others.length) {
      notify({
        projectId: req.project!._id,
        type: 'todo:progress',
        title: `待办有新进度：${todo.title}`,
        body: `${req.user!.name} 提交了进度${note ? `：${note.slice(0, 50)}` : ''}`,
        link: todoLink(req.project!._id),
        metadata: { todoId: todo._id.toString() },
        recipients: others,
        actorId: req.userId!,
      });
    }
    res.status(201).json({ todo: await todoJson(todo) });
  }),
);

todosRouter.post(
  '/:todoId/complete',
  loadActionableTodo,
  upload.array('files', 10),
  ah(async (req, res) => {
    const todo = req.todo!;

    const uploaded = (req.files as Express.Multer.File[]) ?? [];
    const fileDocs = await persistUploads(uploaded, req.project!._id, req.userId);

    todo.status = 'done';
    todo.completedAt = new Date();
    todo.completedBy = req.userId as never;
    todo.completionNote = String(req.body?.completionNote ?? '');
    todo.attachments.push(...fileDocs.map((f) => f._id));
    await todo.save();
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'todo:complete', message: `${req.user!.name}完成了待办「${todo.title}」`, sourceType: 'todo', sourceId: todo._id });
    const people = await loadProjectPeople(req.project!._id);
    const others = people.todoUserIds(todo).filter((id) => id !== req.userId);
    if (others.length) {
      notify({
        projectId: req.project!._id,
        type: 'todo:completed',
        title: `待办已完成：${todo.title}`,
        body: `${req.user!.name} 完成了待办「${todo.title}」`,
        link: todoLink(req.project!._id),
        metadata: { todoId: todo._id.toString() },
        recipients: others,
        actorId: req.userId!,
      });
    }
    res.json({ todo: await todoJson(todo) });
  }),
);
