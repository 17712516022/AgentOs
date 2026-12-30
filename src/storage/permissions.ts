import type { Stats } from 'node:fs';

/**
 * Windows does not implement POSIX permission bits. Node reports synthetic modes
 * (0o666 for files, 0o777 for directories) and mode arguments do not set POSIX
 * permission bits, so checking `mode & 0o077` would reject every Windows data
 * directory and database.
 *
 * On Windows, file protection relies on inherited NTFS ACLs instead. The workbench
 * keeps its data under the user profile by default, whose ACLs grant access only to
 * the owner, Administrators and SYSTEM. The file type and hard-link checks below
 * still apply on every platform.
 */
export const enforcesPosixPermissions = process.platform !== 'win32';

/** No group or world permissions (POSIX only). */
export function isOwnerOnly(info: Stats): boolean {
  return !enforcesPosixPermissions || (info.mode & 0o077) === 0;
}

/** Not writable by group or others (POSIX only). */
export function isNotGroupOrWorldWritable(info: Stats): boolean {
  return !enforcesPosixPermissions || (info.mode & 0o022) === 0;
}
