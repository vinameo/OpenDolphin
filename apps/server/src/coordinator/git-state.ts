import { z } from 'zod';
import type { ChangeState } from '../generated/prisma/client.js';

export const CHANGE_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const BRANCH_PATTERN = /^change\/\d{4}-[a-z0-9-]+$/;
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
export const REPORT_FILE_PATTERN =
  /^(?:openspec\/changes\/(?:archive\/\d{4}-\d{2}-\d{2}-)?[a-z0-9-]+(?:\/[a-z0-9._-]+)+\.md)?$/;

export const GIT_EVENTS = [
  'SPEC_APPROVED',
  'READY_FOR_REVIEW',
  'CHANGES_REQUESTED',
  'APPROVED',
  'MERGED_FOR_UAT',
  'OWNER_FEEDBACK',
  'RELEASE_PR',
  'DONE',
] as const;

export type GitEvent = (typeof GIT_EVENTS)[number];

export const gitStateSchema = z.object({
  changeName: z.string().regex(CHANGE_NAME_PATTERN).max(100),
  branch: z.string().regex(BRANCH_PATTERN).max(150),
  commitSha: z.string().regex(COMMIT_SHA_PATTERN),
  event: z.enum(GIT_EVENTS),
  round: z.number().int().min(0),
  reportFile: z
    .string()
    .max(300)
    .regex(REPORT_FILE_PATTERN)
    .refine((value) => !value.includes('..'), 'reportFile must not contain ..'),
});

export type GitState = z.infer<typeof gitStateSchema>;

const GIT_EVENT_STATES: Record<GitEvent, ChangeState> = {
  SPEC_APPROVED: 'READY_TO_BUILD',
  READY_FOR_REVIEW: 'READY_FOR_REVIEW',
  CHANGES_REQUESTED: 'CHANGES_REQUESTED',
  APPROVED: 'APPROVED',
  MERGED_FOR_UAT: 'IN_UAT',
  OWNER_FEEDBACK: 'OWNER_FEEDBACK',
  RELEASE_PR: 'RELEASE_PR',
  DONE: 'DONE',
};

export function stateFromGitEvent(event: GitEvent): ChangeState {
  return GIT_EVENT_STATES[event];
}
