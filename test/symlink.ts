import { symlinkSync } from 'node:fs';

/**
 * Create a symlink for a test fixture when the platform allows it. Windows only permits
 * file symlinks with Administrator privileges or Developer Mode, while directories can
 * use a junction without elevation. Returns false when the link could not be created.
 */
export function linkOrSkip(target: string, path: string, type?: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, path, process.platform === 'win32' && type === 'dir' ? 'junction' : type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') return false;
    throw error;
  }
}
