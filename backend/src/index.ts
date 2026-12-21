import mongoose from 'mongoose';
import { app } from './app';
import { config } from './config';
import { grantPermissionToAllRoles } from './services/permissions';
import { migrateQQGroupBindings } from './services/qqbot';
import { initStorage } from './services/storage';
import { migrateLinkedDuties, sweepStaleBindings } from './services/personBinding';
import { migrateFinanceFilePurposes, sweepFinanceFiles } from './services/financeFiles';
import { sweepStaleStageUploads } from './services/chunkUploads';
import { startTrialSweeper } from './services/trial';

async function main() {
  await mongoose.connect(config.mongoUri);
  await initStorage();
  await grantPermissionToAllRoles('lostfound:manage');
  await migrateQQGroupBindings();
  await migrateLinkedDuties();
  await migrateFinanceFilePurposes();
  await Promise.all([sweepStaleBindings(), sweepFinanceFiles(), sweepStaleStageUploads()]);
  setInterval(() => {
    void Promise.all([sweepStaleBindings(), sweepFinanceFiles(), sweepStaleStageUploads()]).catch(() => console.error('人员、凭证和暂存上传清扫失败'));
  }, 10 * 60_000).unref();
  startTrialSweeper();
  app.listen(config.port, () => console.log(`backend listening on :${config.port}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
