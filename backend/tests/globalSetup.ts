import { MongoMemoryServer } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    testMongoUri: string;
  }
}

/**
 * 后端测试全局 MongoDB 实例：整套测试仅启动一次内存 mongod，
 * 通过 Vitest provide/inject 传给各 fork worker，并按唯一 dbName 隔离。
 */
export default async function setup(project: TestProject) {
  const mongod = await MongoMemoryServer.create();
  project.provide('testMongoUri', mongod.getUri());
  return async () => {
    await mongod.stop();
  };
}
