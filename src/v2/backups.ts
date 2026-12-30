import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createBackup, readBackupManifest, restoreBackup } from '../storage/backup.js';
import { openStorageSnapshot, type StorageDatabase } from '../storage/database.js';
import { isOwnerOnly } from '../storage/permissions.js';
import { CoreError } from './errors.js';

const snapshotName = /^\d{13}-[a-f0-9-]{36}$/;

export class Backups {
  private busy = false;

  constructor(private readonly storage: StorageDatabase) {}

  private async directory(group: 'backups' | 'restores') {
    const path = join(this.storage.directory, group);
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(path);
    if (!info.isDirectory() || !isOwnerOnly(info) || await realpath(path) !== path) {
      throw new CoreError(409, '备份或恢复目录必须为本机所有者独占的普通目录');
    }
    return path;
  }

  async list() {
    const path = await this.directory('backups');
    const entries = (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && snapshotName.test(entry.name))
      .sort((left, right) => right.name.localeCompare(left.name)).slice(0, 50);
    return {
      directory: path,
      snapshots: await Promise.all(entries.map(async ({ name: id }) => {
        try {
          const { schemaVersion, createdAt } = await readBackupManifest(join(path, id));
          return { id, schemaVersion, createdAt };
        } catch { return { id, damaged: true }; }
      })),
    };
  }

  async create() {
    if (this.busy) throw new CoreError(409, '已有备份或恢复正在进行');
    this.busy = true;
    try {
      const path = await this.directory('backups');
      const id = Date.now() + '-' + randomUUID();
      const source = openStorageSnapshot(this.storage.directory);
      try {
        const { schemaVersion, createdAt } = await createBackup({ db: source }, join(path, id));
        return { id, schemaVersion, createdAt };
      } finally {
        source.close();
      }
    } finally {
      this.busy = false;
    }
  }

  async restore(id: string) {
    if (this.busy) throw new CoreError(409, '已有备份或恢复正在进行');
    if (!snapshotName.test(id)) throw new CoreError(404, '找不到备份');
    this.busy = true;
    try {
      const source = join(await this.directory('backups'), id);
      const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!info?.isDirectory() || await realpath(source) !== source) throw new CoreError(404, '找不到备份');
      const path = join(await this.directory('restores'), Date.now() + '-' + randomUUID());
      try {
        const { schemaVersion } = await restoreBackup(source, path);
        return { path, schemaVersion };
      } catch {
        throw new CoreError(422, '备份完整性校验或恢复写入失败，请检查清单、磁盘空间和目录权限');
      }
    } finally {
      this.busy = false;
    }
  }
}
