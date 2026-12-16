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

export function buildOwnerMessage(input: OwnerMessageInput): string {
  const lines = [
    `Project: ${input.projectSlug} (${input.projectName})`,
    `Change: ${input.changeName}`,
    `Round: ${input.round}`,
    `State: ${input.state}`,
    `Owner action: ${ownerActionFor(input.state)}`,
  ];
  if (input.reason) lines.push(`Reason: ${input.reason}`);
  return lines.join('\n');
}
