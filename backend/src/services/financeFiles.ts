import path from 'node:path';
import type { Types } from 'mongoose';
import { fixFilename } from '../middleware/upload';
import { File } from '../models/File';
import { Transaction } from '../models/Transaction';
import { deleteStored, storeFile } from './storage';

export async function saveFinanceFiles(files: Express.Multer.File[], projectId: Types.ObjectId, userId: Types.ObjectId, ownerEntityId: Types.ObjectId) {
  const ids: Types.ObjectId[] = [];
  for (const file of files) {
    const ref = await storeFile(file.path, projectId + '/' + path.basename(file.path), file.mimetype);
    try {
      const doc = await File.create({
        projectId, uploadedBy: userId, ownerEntityId, purpose: 'finance_attachment',
        filename: fixFilename(file.originalname), path: ref, mime: file.mimetype, size: file.size,
      });
      ids.push(doc._id);
    } catch (error) {
      if (!await File.exists({ projectId, ownerEntityId, path: ref })) await deleteStored(ref, true);
      throw error;
    }
  }
  return ids;
}

export async function removeFinanceFiles(filter: { projectId: Types.ObjectId; ownerEntityId: Types.ObjectId; _id?: Types.ObjectId }) {
  const query = { ...filter, purpose: 'finance_attachment' as const };
  await File.updateMany(query, { $set: { pendingDeleteAt: new Date() } });
  await sweepFinanceFiles(query);
}

export async function sweepFinanceFiles(filter: Record<string, unknown> = {}) {
  const cutoff = new Date(Date.now() - 10 * 60_000);
  for await (const file of File.find({
    ...filter, purpose: 'finance_attachment',
    $or: [{ pendingDeleteAt: { $ne: null } }, { createdAt: { $lt: cutoff } }],
  }).lean().cursor()) {
    if (!file.pendingDeleteAt && await Transaction.exists({ _id: file.ownerEntityId, projectId: file.projectId, attachments: file._id })) continue;
    try {
      await deleteStored(file.path, true);
      await File.deleteOne({ _id: file._id });
    } catch {
      await File.updateOne({ _id: file._id }, { $set: { pendingDeleteAt: new Date() } });
    }
  }
}

export async function migrateFinanceFilePurposes() {
  for await (const tx of Transaction.find({ 'attachments.0': { $exists: true } }).select('attachments projectId').lean().cursor()) {
    await File.updateMany({ _id: { $in: tx.attachments }, projectId: tx.projectId, purpose: { $ne: 'finance_attachment' } },
      { $set: { purpose: 'finance_attachment', ownerEntityId: tx._id } });
  }
}
