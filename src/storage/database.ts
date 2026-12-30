import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAsyncFunction } from 'node:util/types';
import { assertStorageSchema, migrateSchema } from './migrations.js';
import { isNotGroupOrWorldWritable, isOwnerOnly } from './permissions.js';

export const DATABASE_FILE = 'agentos.sqlite';
export const RESTORE_MARKER = 'agentos-restored.json';

type SyncOperation<T> = () => T & (T extends PromiseLike<unknown> ? never : unknown);

export interface StorageDatabase {
  readonly directory: string;
  readonly db: DatabaseSync;
  readonly restored: boolean;
  transaction<T>(operation: SyncOperation<T>): T;
  close(): void;
}

function ensurePrivateFile(path: string): void {
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || !isOwnerOnly(info)) {
    throw new Error('数据库和锁必须是权限为当前用户独占的普通文件');
  }
}

function checkDatabaseFiles(file: string): void {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || !isOwnerOnly(info)) {
    throw new Error('源目录没有受保护的 Agent OS 2.0 数据库文件');
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1 || !isOwnerOnly(sidecar))) {
      throw new Error('SQLite 辅助文件不是受保护的普通文件');
    }
  }
}

export function openStorageSnapshot(directory: string): DatabaseSync {
  const file = join(realpathSync.native(directory), DATABASE_FILE);
  checkDatabaseFiles(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN');
    assertStorageSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openStorage(directory: string): StorageDatabase {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const canonical = realpathSync.native(directory);
  const info = lstatSync(canonical);
  if (!isNotGroupOrWorldWritable(info)) {
    throw new Error('数据目录不能允许其他用户写入');
  }

  const restored = Boolean(lstatSync(join(canonical, RESTORE_MARKER), { throwIfNoEntry: false }));
  const lockPath = join(canonical, 'storage-lock.sqlite');
  ensurePrivateFile(lockPath);
  // SQLite releases the exclusive lock even if the owning process is killed.
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) {
      throw new Error('数据目录正在被另一个 Agent OS 实例使用', { cause: error });
    }
    throw error;
  }

  let database: DatabaseSync | undefined;
  try {
    const file = join(canonical, DATABASE_FILE);
    ensurePrivateFile(file);
    checkDatabaseFiles(file);
    const db = new DatabaseSync(file);
    database = db;
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
    `);
    migrateSchema(db);
    const journal = db.prepare('PRAGMA journal_mode = WAL').get();
    if (journal?.journal_mode !== 'wal') throw new Error('无法启用 SQLite WAL');

    let closed = false;
    return {
      directory: canonical,
      db,
      restored,
      transaction<T>(operation: SyncOperation<T>): T {
        // Calling an async function before checking its return value lets it write after rollback.
        if (isAsyncFunction(operation)) throw new Error('SQLite 事务回调必须同步执行');
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = operation();
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            void Promise.resolve(result).catch(() => {});
            throw new Error('SQLite 事务回调必须同步执行');
          }
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      close() {
        if (closed) return;
        try {
          db.close();
        } finally {
          closed = true;
          lock.close();
        }
      },
    };
  } catch (error) {
    try {
      database?.close();
    } finally {
      lock.close();
    }
    throw error;
  }
}
export function verifyDatabase(db: DatabaseSync): void {
  assertStorageSchema(db);
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
    throw new Error('SQLite 完整性检查失败');
  }
  if (db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('SQLite 外键检查失败');
  }
}

export function canonicalDestination(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (lstatSync(absolute, { throwIfNoEntry: false })) {
      throw new Error('目标路径包含无法解析的符号链接');
    }
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return resolve(canonicalDestination(parent), basename(absolute));
  }
}
