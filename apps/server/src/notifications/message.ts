import type { OwnerNotifyState } from './types.js';

const OWNER_ACTION: Record<OwnerNotifyState, string> = {
  APPROVED: 'cho merge để UAT',
  IN_UAT: 'thử trên merge branch (UAT)',
  RELEASE_PR: 'merge PR phát hành',
  BLOCKED: 'gỡ kẹt: chọn RESUME hoặc DROP',
};

export function ownerActionFor(state: OwnerNotifyState): string {
  return OWNER_ACTION[state];
}

export interface OwnerMessageInput {
  projectSlug: string;
  projectName: string;
  changeName: string;
  round: number;
  state: OwnerNotifyState;
  reason?: string | null;
}

/**
 * Neutralizes mass-mention triggers (@everyone, @here, <!channel>, <!here>, <!everyone>)
 * and non-printable control characters in untrusted agent reason strings.
 */
export function sanitizeNotificationReason(reason: string): string {
  return reason
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/@(everyone|here)\b/gi, '@\u200b$1')
    .replace(/<!(channel|here|everyone)>/gi, '<!\u200b$1>');
}

export function buildOwnerMessage(input: OwnerMessageInput): string {
  const lines = [
    `Project: ${input.projectSlug} (${input.projectName})`,
    `Change: ${input.changeName}`,
    `Round: ${input.round}`,
    `State: ${input.state}`,
    `Owner action: ${ownerActionFor(input.state)}`,
  ];
  if (input.reason) lines.push(`Reason: ${sanitizeNotificationReason(input.reason)}`);
  return lines.join('\n');
}
