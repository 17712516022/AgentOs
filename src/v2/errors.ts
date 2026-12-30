import type { DenialReason } from './audit.js';

export class CoreError extends Error {
  constructor(readonly status: number, message: string, readonly denial?: DenialReason) { super(message); }
}
