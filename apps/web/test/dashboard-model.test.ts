import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  actionError,
  adminLoginErrorMessage,
  alertContent,
  beginWrite,
  buildActionBody,
  elapsedLabel,
  endWrite,
  IDLE_WRITE,
  initialRefreshPlan,
  isLeaseActive,
  markRefreshed,
  NETWORK_ERROR_MESSAGE,
  nextRefreshAt,
  overviewPath,
  remainingLabel,
  roundLabel,
  SESSION_CHANGED_MESSAGE,
  setVisibility,
  shouldRefresh,
  snapshotAction,
  stageFor,
  STAGE_NAMES,
  stateLabel,
  validateReason,
  type AlertView,
  type ChangeState,
  type SessionView,
} from '../src/dashboard-model.ts';

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: 'sess-1',
    project: { id: 'proj-1', slug: 'sohocvu', name: 'SoHocVu' },
    changeName: '0001-demo',
    branch: 'change/0001-demo',
    state: 'BUILDING',
    round: 1,
    expectedSha: 'a'.repeat(40),
    reportFile: null,
    summary: null,
    consecutiveRejects: 0,
    resumeState: null,
    blockReason: null,
    progressNote: null,
    progressUpdatedAt: null,
    readyAt: '2026-12-16T10:00:00.000Z',
    updatedAt: '2026-12-16T10:00:00.000Z',
    leaseExpiresAt: '2026-12-16T11:00:00.000Z',
    holder: {
      agentId: 'agent-1',
      role: 'WORKER',
      hostname: 'dev-box',
      workspace: '/work/sohocvu',
      lastSeenAt: '2026-12-16T10:00:00.000Z',
      grantRevoked: false,
    },
    ...overrides,
  };
}

function alert(overrides: Partial<AlertView>): AlertView {
  return {
    kind: 'CHANGE_BLOCKED',
    severity: 'critical',
    since: '2026-12-16T10:00:00.000Z',
    reason: null,
    session: session(),
    ...overrides,
  };
}

test('refresh schedule refreshes every 5s only while the tab is visible', () => {
  let now = 1_000_000;
  let plan = initialRefreshPlan('visible');
  assert.equal(shouldRefresh(plan, now), true);
  plan = markRefreshed(plan, now);

  now += 4_999;
  assert.equal(shouldRefresh(plan, now), false);
  now += 1;
  assert.equal(shouldRefresh(plan, now), true);
  plan = markRefreshed(plan, now);

  plan = setVisibility(plan, 'hidden');
  now += 60_000;
  assert.equal(shouldRefresh(plan, now), false);

  plan = setVisibility(plan, 'visible');
  assert.equal(shouldRefresh(plan, now), true);
  plan = markRefreshed(plan, now);
  now += 5_000;
  assert.equal(shouldRefresh(plan, now), true);
});

test('going from hidden to visible schedules an immediate refresh', () => {
  let plan = initialRefreshPlan('visible');
  plan = markRefreshed(plan, 1_000_000);
  plan = setVisibility(plan, 'hidden');
  assert.equal(nextRefreshAt(plan), null);
  plan = setVisibility(plan, 'visible');
  assert.equal(nextRefreshAt(plan), null);
  assert.equal(shouldRefresh(plan, 1_005_000), true);
});

test('double-click guard lets only one write start until it finishes', () => {
  const first = beginWrite(IDLE_WRITE, 'session:release');
  assert.equal(first.started, true);
  const second = beginWrite(first.state, 'session:release');
  assert.equal(second.started, false);
  const third = beginWrite(first.state, 'session:drop');
  assert.equal(third.started, false);
  assert.equal(second.state.inFlight, 'session:release');

  const idle = endWrite();
  assert.equal(idle.inFlight, null);
  const next = beginWrite(idle, 'session:drop');
  assert.equal(next.started, true);
});

test('write payload keeps the expected snapshot even after the table refreshes', () => {
  const shown = session();
  const snapshot = snapshotAction(shown);
  const refreshed = session({ state: 'REVIEWING', round: 2, holder: { ...shown.holder!, agentId: 'agent-2' } });

  const release = buildActionBody('release', snapshot);
  assert.deepEqual(release, {
    expected: { state: 'BUILDING', round: 1, holderId: 'agent-1' },
  });
  assert.equal(JSON.stringify(release).includes('REVIEWING'), false);

  const drop = buildActionBody('drop', snapshot, '  stuck for too long  ');
  assert.deepEqual(drop, {
    expected: { state: 'BUILDING', round: 1, holderId: 'agent-1' },
    reason: 'stuck for too long',
  });

  const noHolder = snapshotAction(
    session({ state: 'READY_TO_BUILD', round: 1, holder: null, leaseExpiresAt: null }),
  );
  assert.deepEqual(buildActionBody('resume', noHolder, 'fix'), {
    expected: { state: 'READY_TO_BUILD', round: 1, holderId: null },
    reason: 'fix',
  });
  assert.equal(snapshot.expected.holderId, 'agent-1');
  assert.equal(refreshed.state, 'REVIEWING');
});

test('action reasons are trimmed, required where needed and limited to 500 characters', () => {
  assert.equal(validateReason('   ', true).ok, false);
  assert.equal(validateReason('ok', true).ok, true);
  assert.equal(validateReason('', false).ok, true);
  assert.equal(validateReason('x'.repeat(500), true).ok, true);
  assert.equal(validateReason(`x${'y'.repeat(500)}`, true).ok, false);
  assert.equal(validateReason('bad\u0007char', true).ok, false);
});

test('lease activity follows serverTime, not the browser clock', () => {
  const s = session({ leaseExpiresAt: '2026-12-16T11:00:00.000Z' });
  assert.equal(isLeaseActive(s, '2026-12-16T10:59:59.000Z'), true);
  assert.equal(isLeaseActive(s, '2026-12-16T11:00:00.000Z'), false);
  assert.equal(isLeaseActive({ leaseExpiresAt: null }, '2026-12-16T10:00:00.000Z'), false);
});

test('overview path encodes filters', () => {
  assert.equal(overviewPath('', false), '/api/admin/overview');
  assert.equal(overviewPath('sohocvu', true), '/api/admin/overview?project=sohocvu&includeFinished=1');
  assert.equal(overviewPath('a b&c', false), '/api/admin/overview?project=a+b%26c');
});

test('relative time labels are computed from serverTime', () => {
  const serverTime = '2026-12-16T12:00:00.000Z';
  assert.equal(elapsedLabel('2026-12-16T11:57:00.000Z', serverTime), '3 phút trước');
  assert.equal(elapsedLabel('2026-12-16T11:59:58.000Z', serverTime), 'vừa xong');
  assert.equal(remainingLabel('2026-12-16T13:34:00.000Z', serverTime), 'còn 94 phút');
  assert.equal(remainingLabel('2026-12-16T11:00:00.000Z', serverTime), 'đã hết hạn');
});

test('alert content follows kind and reason', () => {
  const blocked = alertContent(
    alert({
      kind: 'CHANGE_BLOCKED',
      session: session({
        state: 'BLOCKED',
        blockReason: { untrusted: true, text: 'gate failed' },
        resumeState: 'READY_FOR_REVIEW',
      }),
    }),
    3,
  );
  assert.match(blocked.message, /gate failed/);
  assert.match(blocked.message, /Chờ Reviewer duyệt/);
  assert.match(blocked.action, /Cho chạy tiếp/);
  assert.match(blocked.action, /Hủy change/);

  const expired = alertContent(alert({ kind: 'LEASE_EXPIRED' }), 3);
  assert.match(expired.message, /quá hạn lease/);
  assert.match(expired.action, /Gỡ lease/);

  const approved = alertContent(
    alert({ kind: 'OWNER_ACTION_REQUIRED', severity: 'warning', session: session({ state: 'APPROVED' }) }),
    3,
  );
  assert.match(approved.message, /cho merge để UAT/);
  const inUat = alertContent(
    alert({ kind: 'OWNER_ACTION_REQUIRED', severity: 'warning', session: session({ state: 'IN_UAT' }) }),
    3,
  );
  assert.match(inUat.message, /thử trên nhánh merge/);
  const release = alertContent(
    alert({ kind: 'OWNER_ACTION_REQUIRED', severity: 'warning', session: session({ state: 'RELEASE_PR' }) }),
    3,
  );
  assert.match(release.message, /merge PR phát hành/);

  const silent = alertContent(
    alert({ kind: 'HOLDER_STALE', severity: 'warning', reason: 'SILENT' }),
    3,
  );
  assert.match(silent.message, /dev-box/);
  assert.match(silent.message, /im lặng quá 30 phút/);
  assert.match(silent.action, /Gỡ lease/);

  const revoked = alertContent(
    alert({ kind: 'HOLDER_STALE', severity: 'warning', reason: 'GRANT_REVOKED' }),
    3,
  );
  assert.match(revoked.message, /không còn quyền kết nối/);
  assert.match(revoked.action, /Gỡ lease/);

  const rejects = alertContent(
    alert({
      kind: 'HIGH_REJECT_STREAK',
      severity: 'warning',
      session: session({ consecutiveRejects: 2 }),
    }),
    3,
  );
  assert.match(rejects.message, /2\/3/);
  assert.match(rejects.message, /BLOCKED/);

  const noAgent = alertContent(
    alert({
      kind: 'QUEUE_UNATTENDED',
      severity: 'warning',
      reason: 'NO_AGENT',
      session: session({ state: 'READY_FOR_REVIEW' }),
    }),
    3,
  );
  assert.match(noAgent.message, /Reviewer/);
  assert.match(noAgent.message, /Không có cửa sổ/);

  const busy = alertContent(
    alert({
      kind: 'QUEUE_UNATTENDED',
      severity: 'warning',
      reason: 'AGENTS_BUSY',
      session: session({ state: 'READY_TO_BUILD' }),
    }),
    3,
  );
  assert.match(busy.message, /Worker/);
  assert.match(busy.message, /đang bận change khác/);
});

test('every ChangeState maps to a stage and Vietnamese label', () => {
  const expected: Record<ChangeState, { stage: number | null; branch: string; label: string }> = {
    READY_TO_BUILD: { stage: 1, branch: 'main', label: 'Chờ Worker nhận code' },
    BUILDING: { stage: 1, branch: 'main', label: 'Worker đang code' },
    READY_FOR_REVIEW: { stage: 2, branch: 'main', label: 'Chờ Reviewer duyệt' },
    REVIEWING: { stage: 2, branch: 'main', label: 'Reviewer đang duyệt' },
    CHANGES_REQUESTED: { stage: 1, branch: 'fix', label: 'Chờ Worker sửa theo review' },
    OWNER_FEEDBACK: { stage: 1, branch: 'fix', label: 'Chờ Worker sửa góp ý UAT' },
    FIXING: { stage: 1, branch: 'fix', label: 'Worker đang sửa' },
    APPROVED: { stage: 3, branch: 'main', label: 'Đã duyệt — chờ Owner cho merge UAT' },
    IN_UAT: { stage: 3, branch: 'main', label: 'Đang UAT trên nhánh merge' },
    RELEASE_PR: { stage: 4, branch: 'main', label: 'Chờ Owner merge PR phát hành' },
    DONE: { stage: 5, branch: 'main', label: 'Đã hoàn tất' },
    BLOCKED: { stage: null, branch: 'blocked', label: 'Bị chặn — cần Owner xử lý' },
    DROPPED: { stage: null, branch: 'dropped', label: 'Đã hủy' },
  };
  for (const [state, want] of Object.entries(expected) as [ChangeState, (typeof expected)[ChangeState]][]) {
    const info = stageFor(state);
    assert.equal(info.stage, want.stage, state);
    assert.equal(info.branch, want.branch, state);
    assert.equal(info.statusLabel, want.label, state);
    assert.equal(stateLabel(state), want.label, state);
    assert.equal(info.stages.length, 5);
    assert.deepEqual([...info.stages], [...STAGE_NAMES]);
  }
  assert.equal(stageFor('APPROVED').turnLabel, 'Owner');
  assert.equal(stageFor('DONE').turnLabel, 'Không');
  assert.equal(stageFor('BLOCKED').kitStep, 'Bị kẹt / Stop rule');
});

test('round badge shows fix loop rounds', () => {
  assert.equal(roundLabel('BUILDING', 1), 'Round 1');
  assert.equal(roundLabel('BUILDING', 2), 'Sửa (Round 2)');
  assert.equal(roundLabel('FIXING', 2), 'Sửa (Round 2)');
  assert.equal(roundLabel('CHANGES_REQUESTED', 1), 'Sửa (Round 1)');
});

test('admin login errors distinguish wrong password, lockout, network and wrong origin', () => {
  const wrong = adminLoginErrorMessage(401, { error: 'invalid_credentials' });
  assert.match(wrong.message, /Sai mật khẩu/);
  assert.equal(wrong.expectedOrigin, null);

  const locked = adminLoginErrorMessage(429, { error: 'rate_limited', retryAfterMinutes: 7 });
  assert.match(locked.message, /khóa tạm thời/);
  assert.match(locked.message, /7 phút/);
  const lockedSeconds = adminLoginErrorMessage(429, { error: 'rate_limited', retryAfterSeconds: 125 });
  assert.match(lockedSeconds.message, /3 phút/);

  const network = adminLoginErrorMessage(0, null);
  assert.equal(network.message, NETWORK_ERROR_MESSAGE);
  assert.match(network.message, /kết nối/);

  const origin = adminLoginErrorMessage(403, {
    error: 'origin_not_allowed',
    expectedOrigin: 'https://dolphin.example.ts.net',
  });
  assert.match(origin.message, /sai địa chỉ/);
  assert.equal(origin.expectedOrigin, 'https://dolphin.example.ts.net');
});

test('session_changed reloads and closes the dialog without resending', () => {
  const changed = actionError(409, { error: 'session_changed', currentState: 'REVIEWING' });
  assert.equal(changed.kind, 'session_changed');
  assert.equal(changed.message, SESSION_CHANGED_MESSAGE);
  assert.equal(changed.reload, true);
  assert.equal(changed.closeDialog, true);

  const invalid = actionError(409, { error: 'invalid_state', currentState: 'DONE' });
  assert.equal(invalid.kind, 'invalid_state');
  assert.equal(invalid.reload, true);

  const unauthorized = actionError(401, { error: 'unauthorized' });
  assert.equal(unauthorized.kind, 'unauthorized');
  assert.equal(unauthorized.reload, false);
});
