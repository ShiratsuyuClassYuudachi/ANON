import { Schema, model, models, type Model } from 'mongoose';

interface IInviteQuota {
  _id: string;
  count: number;
  expiresAt: Date;
}

const schema = new Schema<IInviteQuota>({
  _id: String,
  count: { type: Number, required: true },
  expiresAt: { type: Date, required: true },
});
schema.index({ expiresAt: 1 });

export const InviteQuota: Model<IInviteQuota> =
  models.InviteQuota ?? model<IInviteQuota>('InviteQuota', schema);
