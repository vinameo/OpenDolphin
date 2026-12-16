import type { ChangeState } from '../generated/prisma/client.js';
import type { ChangeChanged } from '../coordinator/change-event-bus.js';

export const NOTIFY_KINDS = ['none', 'ntfy', 'discord', 'slack', 'telegram'] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export const OWNER_NOTIFY_STATES = ['APPROVED', 'IN_UAT', 'RELEASE_PR', 'BLOCKED'] as const;
export type OwnerNotifyState = (typeof OWNER_NOTIFY_STATES)[number];

export function isOwnerNotifyState(state: ChangeState): state is OwnerNotifyState {
  return (OWNER_NOTIFY_STATES as readonly ChangeState[]).includes(state);
}

export interface OwnerNotificationEvent {
  projectId: string;
  changeName: string;
  round: number;
  state: OwnerNotifyState;
  reason?: string | null;
}

export interface CoordinatorHooks {
  onOwnerNotify?: (event: OwnerNotificationEvent) => void;
  onChange?: (event: ChangeChanged) => void;
}
