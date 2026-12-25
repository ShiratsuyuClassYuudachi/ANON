import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, inject } from 'vitest';

const poolId = process.env.VITEST_POOL_ID ?? String(process.pid);
const workerUploadDir = path.join(os.tmpdir(), `anon-test-uploads-${poolId}-${crypto.randomBytes(4).toString('hex')}`);

// 在测试文件加载 app/config 前设置独立上传目录，避免并发写盘冲突
process.env.UPLOAD_DIR = workerUploadDir;
fs.mkdirSync(workerUploadDir, { recursive: true });

let fallbackMongod: { stop: () => Promise<boolean> } | null = null;

async function clearAllCollections() {
  const db = mongoose.connection.db;
  if (!db) return;
  const cols = await db.collections();
  await Promise.all(cols.map((col) => col.deleteMany({})));
}

beforeAll(async () => {
  let uri = inject('testMongoUri') || process.env.TEST_MONGO_URI;
  if (!uri) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    const created = await MongoMemoryServer.create();
    fallbackMongod = created;
    uri = created.getUri();
  }
  // 同一 worker 复用固定库名，避免跨文件反复 dropDatabase/重建索引触发 WiredTiger 全局锁
  await mongoose.connect(uri, { dbName: `anon_test_w${poolId}` });
  // 等待所有已注册模型的唯一索引就绪后再跑用例，消除并发幂等测试竞态
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  await clearAllCollections();
});

afterEach(async () => {
  await clearAllCollections();
});

afterAll(async () => {
  try {
    await clearAllCollections().catch(() => {});
    await mongoose.disconnect();
  } finally {
    if (fallbackMongod) {
      await fallbackMongod.stop();
      fallbackMongod = null;
    }
    fs.rmSync(workerUploadDir, { recursive: true, force: true });
  }
});
