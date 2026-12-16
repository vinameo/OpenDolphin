import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  actionError,
  activityLabel,
  adminLoginErrorMessage,
  alertActionKind,
  alertContent,
  availableSessionActions,
  beginWrite,
  buildActionBody,
  countTiles,
  elapsedLabel,
  endWrite,
  errorDestination,
  escapeTarget,
  eventActorName,
  eventLabel,
  formatDuration,
  groupAgents,
  groupGrants,
  headerBadge,
  IDLE_WRITE,
  initialRefreshPlan,
  isEmptySystem,
  isLeaseActive,
  markRefreshed,
  NETWORK_ERROR_MESSAGE,
  nextRefreshAt,
  noticeAutoDismissMs,
  NOTICE_DISMISS_MS,
  oneLine,
  overviewPath,
  releaseNeedsConfirm,
  remainingLabel,
  roundLabel,
  rowNote,
  SESSION_CHANGED_MESSAGE,
  sessionActorText,
  setVisibility,
  shortSha,
  showRoundBadge,
  shouldRefresh,
  snapshotAction,
  stageBar,
  stageFor,
  STAGE_NAMES,
  stateLabel,
  tabCounts,
  turnText,
  validateReason,
  visibleEvents,
  workspaceBase,
  type AgentView,
  type AlertView,
  type ChangeState,
  type GrantView,
  type Overview,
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
  assert.equal(remainingLabel('2026-12-16T13:34:00.000Z', serverTime), 'còn 1 giờ 34 phút');
  assert.equal(remainingLabel('2026-12-16T11:00:00.000Z', serverTime), 'đã hết hạn');
});

test('formatDuration uses hours and minutes from 60 minutes and days from 24 hours', () => {
  assert.equal(formatDuration(59 * 1000), '59 giây');
  assert.equal(formatDuration(90 * 1000), '1 phút');
  assert.equal(formatDuration(60 * 60 * 1000), '1 giờ');
  assert.equal(formatDuration(94 * 60 * 1000), '1 giờ 34 phút');
  assert.equal(formatDuration(403 * 60 * 1000), '6 giờ 43 phút');
  assert.equal(formatDuration(24 * 60 * 60 * 1000), '1 ngày');
  assert.equal(formatDuration(49 * 60 * 60 * 1000), '2 ngày');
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
  assert.match(blocked.message, /Cho chạy tiếp/);
  assert.match(blocked.message, /Hủy change/);

  const expired = alertContent(alert({ kind: 'LEASE_EXPIRED' }), 3);
  assert.match(expired.message, /quá hạn lease/);
  assert.equal(alertActionKind('LEASE_EXPIRED'), 'release');

  const approved = alertContent(
    alert({ kind: 'OWNER_ACTION_REQUIRED', severity: 'warning', session: session({ state: 'APPROVED' }) }),
    3,
  );
  assert.match(approved.message, /cho merge để UAT/);
  assert.equal(approved.message.includes('Mở chi tiết change'), false);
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
  assert.match(silent.message, /kiểm tra cửa sổ trước/);
  assert.equal(alertActionKind('HOLDER_STALE'), 'release');

  const revoked = alertContent(
    alert({ kind: 'HOLDER_STALE', severity: 'warning', reason: 'GRANT_REVOKED' }),
    3,
  );
  assert.match(revoked.message, /không còn quyền kết nối/);
  assert.equal(revoked.message.match(/không còn quyền kết nối/g)?.length, 1);
  assert.equal(alertActionKind('CHANGE_BLOCKED'), 'open');
  assert.equal(alertActionKind('OWNER_ACTION_REQUIRED'), 'open');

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

function agent(overrides: Partial<AgentView> = {}): AgentView {
  return {
    id: 'agent-1',
    grantId: 'grant-1',
    role: 'WORKER',
    hostname: 'dev-box',
    workspace: '/work/sohocvu',
    project: { id: 'proj-1', slug: 'sohocvu', name: 'SoHocVu' },
    lastSeenAt: '2026-12-16T10:00:00.000Z',
    activity: 'WORKING',
    session: session(),
    waitChangeName: null,
    ...overrides,
  };
}

function grant(overrides: Partial<GrantView> = {}): GrantView {
  return {
    id: 'grant-1',
    clientName: 'Antigravity',
    username: 'worker',
    role: 'WORKER',
    agentCount: 1,
    createdAt: '2026-12-15T10:00:00.000Z',
    lastSeenAt: '2026-12-16T10:00:00.000Z',
    revokedAt: null,
    ...overrides,
  };
}

function overview(overrides: Partial<Overview> = {}): Overview {
  return {
    serverTime: '2026-12-16T12:00:00.000Z',
    stopRuleRounds: 3,
    counts: {
      activeSessions: 4,
      workingAgents: 2,
      waitingAgents: 1,
      ownerPending: 1,
      criticalAlerts: 1,
      warningAlerts: 2,
    },
    truncated: {
      projects: false,
      agents: false,
      sessions: false,
      alerts: false,
      grants: false,
    },
    projects: [{ id: 'proj-1', slug: 'sohocvu', name: 'SoHocVu' }],
    agents: [],
    sessions: [],
    alerts: [],
    grants: [],
    ...overrides,
  };
}

test('oneLine collapses all whitespace and newlines for single-line Untrusted text', () => {
  assert.equal(oneLine('  dòng 1\n\n dòng\t2  '), 'dòng 1 dòng 2');
  assert.equal(oneLine('bình thường'), 'bình thường');
});

test('header badge follows offline, alert count and empty overview order', () => {
  assert.equal(
    headerBadge({ hasOverview: false, offline: true, criticalAlerts: 0, warningAlerts: 0 }),
    null,
  );
  assert.deepEqual(
    headerBadge({ hasOverview: true, offline: true, criticalAlerts: 3, warningAlerts: 1 }),
    { tone: 'gray', label: 'Mất kết nối' },
  );
  assert.deepEqual(
    headerBadge({ hasOverview: true, offline: false, criticalAlerts: 1, warningAlerts: 2 }),
    { tone: 'red', label: '3 cảnh báo' },
  );
  assert.deepEqual(
    headerBadge({ hasOverview: true, offline: false, criticalAlerts: 0, warningAlerts: 2 }),
    { tone: 'yellow', label: '2 cảnh báo' },
  );
  assert.deepEqual(
    headerBadge({ hasOverview: true, offline: false, criticalAlerts: 0, warningAlerts: 0 }),
    { tone: 'green', label: 'Ổn định' },
  );
});

test('empty system is true only when projects, agents, sessions and grants are all empty', () => {
  assert.equal(
    isEmptySystem({ projects: [], agents: [], sessions: [], grants: [] }),
    true,
  );
  assert.equal(
    isEmptySystem({ projects: [], agents: [agent()], sessions: [], grants: [] }),
    false,
  );
  assert.equal(
    isEmptySystem({ projects: [], agents: [], sessions: [session()], grants: [] }),
    false,
  );
  assert.equal(
    isEmptySystem({ projects: [], agents: [], sessions: [], grants: [grant()] }),
    false,
  );
  assert.equal(
    isEmptySystem({
      projects: [{ id: 'p', slug: 'p', name: 'P' }],
      agents: [],
      sessions: [],
      grants: [],
    }),
    false,
  );
});

test('count strip uses short labels, counts values and alert detail only above zero', () => {
  const tiles = countTiles(overview().counts);
  assert.deepEqual(
    tiles.map((tile) => tile.label),
    ['Đang chạy', 'Agent bận', 'Trực chờ', 'Chờ bạn', 'Cảnh báo'],
  );
  assert.deepEqual(
    tiles.map((tile) => tile.value),
    [4, 2, 1, 1, 3],
  );
  assert.equal(tiles[4]?.detail, '1 nghiêm trọng · 2 cảnh báo');
  const zero = countTiles({ ...overview().counts, criticalAlerts: 0, warningAlerts: 0 });
  assert.equal(zero[4]?.value, 0);
  assert.equal(zero[4]?.detail, null);
});

test('agent and grant grouping plus tab counts handle truncated lists', () => {
  const agents = [
    agent({ id: 'a1', activity: 'WORKING' }),
    agent({ id: 'a2', activity: 'STALE' }),
    agent({ id: 'a3', activity: 'WAITING' }),
    agent({ id: 'a4', activity: 'IDLE' }),
  ];
  const grants = [grant({ id: 'g1' }), grant({ id: 'g2', revokedAt: '2026-12-16T10:00:00.000Z' })];
  assert.equal(groupAgents(agents).active.length, 3);
  assert.equal(groupAgents(agents).idle.length, 1);
  assert.equal(groupGrants(grants).active.length, 1);
  assert.equal(groupGrants(grants).revoked.length, 1);

  const base = overview({ agents, grants });
  assert.deepEqual(tabCounts(base), {
    change: { value: 4, plus: false, label: '4' },
    agent: { value: 3, plus: false, label: '3' },
    connections: { value: 1, plus: false, label: '1' },
  });

  const truncatedNoIdle = overview({
    agents: agents.filter((item) => item.activity !== 'IDLE'),
    grants: grants.filter((item) => item.revokedAt === null),
    truncated: { ...base.truncated, agents: true, grants: true },
  });
  const truncatedCounts = tabCounts(truncatedNoIdle);
  assert.deepEqual(truncatedCounts.agent, { value: 3, plus: true, label: '3+' });
  assert.deepEqual(truncatedCounts.connections, { value: 1, plus: true, label: '1+' });

  const truncatedWithIdleAndRevoked = overview({
    agents,
    grants,
    truncated: { ...base.truncated, agents: true, grants: true },
  });
  const noPlus = tabCounts(truncatedWithIdleAndRevoked);
  assert.equal(noPlus.agent.plus, false);
  assert.equal(noPlus.agent.label, '3');
  assert.equal(noPlus.connections.plus, false);
  assert.equal(noPlus.connections.label, '1');
});

test('session row helpers omit turn for finished changes and prefer block reason', () => {
  assert.equal(turnText('BUILDING'), 'Worker (đang giữ)');
  assert.equal(turnText('BLOCKED'), 'Owner');
  assert.equal(turnText('DONE'), null);
  assert.equal(turnText('DROPPED'), null);

  const held = session();
  assert.equal(sessionActorText(held), 'Worker · dev-box');
  assert.equal(
    sessionActorText(session({ holder: null, state: 'READY_FOR_REVIEW' })),
    'Reviewer',
  );
  assert.equal(sessionActorText(session({ state: 'DONE', holder: held.holder })), null);
  assert.equal(sessionActorText(session({ state: 'DROPPED', holder: null })), null);

  const noteBlock = session({
    blockReason: { untrusted: true, text: 'gate failed' },
    progressNote: { untrusted: true, text: 'step 1' },
  });
  assert.equal(rowNote(noteBlock)?.text, 'gate failed');
  const noteProgress = session({ progressNote: { untrusted: true, text: 'step 1' } });
  assert.equal(rowNote(noteProgress)?.text, 'step 1');
  assert.equal(rowNote(session()), null);
});

test('round badge only shows for fix loop or rounds beyond the first', () => {
  assert.equal(showRoundBadge('BUILDING', 1), false);
  assert.equal(showRoundBadge('BUILDING', 2), true);
  assert.equal(showRoundBadge('FIXING', 1), true);
  assert.equal(showRoundBadge('CHANGES_REQUESTED', 1), true);
  assert.equal(showRoundBadge('OWNER_FEEDBACK', 1), true);
});

test('workspace base name and short commit sha', () => {
  assert.equal(workspaceBase('/home/me/projects/sohocvu'), 'sohocvu');
  assert.equal(workspaceBase('/home/me/projects/sohocvu/'), 'sohocvu');
  assert.equal(workspaceBase('C:\\work\\sohocvu'), 'sohocvu');
  assert.equal(shortSha('a'.repeat(40)), 'aaaaaaa');
  assert.equal(shortSha('1234567').length, 7);
});

test('stage bar colors and aria labels cover every ChangeState', () => {
  const expected: Record<ChangeState, { tone: 'current' | 'fix' | null; target: number | null }> = {
    READY_TO_BUILD: { tone: 'current', target: 1 },
    BUILDING: { tone: 'current', target: 1 },
    READY_FOR_REVIEW: { tone: 'current', target: 2 },
    REVIEWING: { tone: 'current', target: 2 },
    CHANGES_REQUESTED: { tone: 'fix', target: 1 },
    OWNER_FEEDBACK: { tone: 'fix', target: 1 },
    FIXING: { tone: 'fix', target: 1 },
    APPROVED: { tone: 'current', target: 3 },
    IN_UAT: { tone: 'current', target: 3 },
    RELEASE_PR: { tone: 'current', target: 4 },
    DONE: { tone: 'current', target: 5 },
    BLOCKED: { tone: null, target: null },
    DROPPED: { tone: null, target: null },
  };
  for (const [state, want] of Object.entries(expected) as [ChangeState, (typeof expected)[ChangeState]][]) {
    const bar = stageBar(state);
    assert.equal(bar.segments.length, 5, state);
    if (want.target === null) {
      assert.deepEqual(
        bar.segments.map((segment) => segment.tone),
        ['pending', 'pending', 'pending', 'pending', 'pending'],
        state,
      );
    } else {
      assert.equal(bar.segments[want.target - 1]?.tone, want.tone, state);
      for (let index = 0; index < bar.segments.length; index += 1) {
        const segment = bar.segments[index];
        if (!segment) continue;
        if (segment.stage < want.target) assert.equal(segment.tone, 'passed', `${state} ${segment.stage}`);
        if (segment.stage > want.target) assert.equal(segment.tone, 'pending', `${state} ${segment.stage}`);
        assert.equal(segment.ariaLabel, `Chặng ${segment.stage}/5: ${segment.name}`);
        assert.equal(segment.name, STAGE_NAMES[index]?.replace(/^\d+\.\s*/, ''));
      }
      const targetName = STAGE_NAMES[want.target - 1]?.replace(/^\d+\.\s*/, '');
      assert.equal(bar.ariaLabel, `Chặng ${want.target}/5: ${targetName}`);
    }
  }

  const blocked = stageBar('BLOCKED', 'READY_FOR_REVIEW');
  assert.deepEqual(
    blocked.segments.map((segment) => segment.tone),
    ['passed', 'blocked', 'pending', 'pending', 'pending'],
  );
  assert.equal(blocked.segments[1]?.ariaLabel, 'Bị chặn ở chặng 2/5: Kiểm duyệt');
  assert.equal(blocked.ariaLabel, 'Bị chặn ở chặng 2/5: Kiểm duyệt');

  const blockedNoResume = stageBar('BLOCKED', null);
  assert.equal(blockedNoResume.ariaLabel, 'Chưa xác định chặng');
  const blockedDropped = stageBar('BLOCKED', 'DROPPED');
  assert.deepEqual(
    blockedDropped.segments.map((segment) => segment.tone),
    ['pending', 'pending', 'pending', 'pending', 'pending'],
  );
  assert.equal(blockedDropped.ariaLabel, 'Chưa xác định chặng');
});

test('all 15 ChangeEvent labels are Vietnamese and unknown ones fall back', () => {
  const expected: Record<string, string> = {
    SPEC_APPROVED: 'Spec đã duyệt',
    READY_FOR_REVIEW: 'Bàn giao chờ duyệt',
    CHANGES_REQUESTED: 'Reviewer yêu cầu sửa',
    APPROVED: 'Reviewer đã duyệt',
    MERGED_FOR_UAT: 'Đã merge để UAT',
    OWNER_FEEDBACK: 'Owner góp ý cần sửa',
    RELEASE_PR: 'Đã mở PR phát hành',
    DONE: 'Hoàn tất',
    ACQUIRED: 'Nhận việc',
    LEASE_RELEASED: 'Nhả lease',
    BLOCKED: 'Bị chặn',
    RESUMED: 'Cho chạy tiếp',
    DROPPED: 'Đã hủy',
    SYNCED_FROM_GIT: 'Đồng bộ từ Git',
    PROGRESS_NOTE: 'Cập nhật bước con',
  };
  assert.equal(Object.keys(expected).length, 15);
  for (const [code, label] of Object.entries(expected)) {
    assert.equal(eventLabel(code), label, code);
  }
  assert.equal(eventLabel('SOMETHING_ELSE'), 'Sự kiện khác');
});

test('event actor name never exposes a raw CUID', () => {
  const agents = [agent({ id: 'cmrawidworker', role: 'WORKER', hostname: 'box-1' })];
  const holder = {
    agentId: 'cmrawidholder',
    role: 'REVIEWER' as const,
    hostname: 'box-2',
  };
  assert.equal(eventActorName(null, agents, holder), 'Admin / Hệ thống');
  assert.equal(eventActorName('cmrawidworker', agents, holder), 'Worker · box-1');
  assert.equal(eventActorName('cmrawidholder', agents, holder), 'Reviewer · box-2');
  assert.equal(eventActorName('cmrawidunknown', agents, holder), 'Agent');
  const text = eventActorName('cmrawidunknown', agents, holder);
  assert.equal(text.includes('cmrawid'), false);
});

test('timeline shows the 10 newest events until expanded', () => {
  const events = Array.from({ length: 14 }, (_, index) => index);
  assert.deepEqual(visibleEvents(events, false), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(visibleEvents(events, true).length, 14);
  assert.equal(visibleEvents(events.slice(0, 10), false).length, 10);
});

test('Escape picks dialog over drawer and ignores composing or busy states', () => {
  assert.equal(
    escapeTarget({ dialogOpen: true, drawerOpen: true, busy: false, isComposing: false }),
    'dialog',
  );
  assert.equal(
    escapeTarget({ dialogOpen: false, drawerOpen: true, busy: false, isComposing: false }),
    'drawer',
  );
  assert.equal(
    escapeTarget({ dialogOpen: true, drawerOpen: true, busy: true, isComposing: false }),
    null,
  );
  assert.equal(
    escapeTarget({ dialogOpen: true, drawerOpen: true, busy: false, isComposing: true }),
    null,
  );
  assert.equal(
    escapeTarget({ dialogOpen: false, drawerOpen: false, busy: false, isComposing: false }),
    null,
  );
});

test('only success notices auto dismiss after 4 seconds', () => {
  assert.equal(NOTICE_DISMISS_MS, 4000);
  assert.equal(noticeAutoDismissMs('success'), 4000);
  assert.equal(noticeAutoDismissMs('error'), null);
});

test('action errors go to notice when there is no dialog or the dialog closes', () => {
  const network = actionError(0, null);
  const changed = actionError(409, { error: 'session_changed' });
  const invalid = actionError(409, { error: 'invalid_state' });
  const serverError = actionError(500, { error: 'internal_error' });
  assert.equal(errorDestination(network, false), 'notice');
  assert.equal(errorDestination(serverError, false), 'notice');
  assert.equal(errorDestination(changed, true), 'notice');
  assert.equal(errorDestination(invalid, true), 'notice');
  assert.equal(errorDestination(serverError, true), 'dialog');
  assert.equal(errorDestination(network, true), 'dialog');
});

test('release requires confirmation when the lease is active or on any HOLDER_STALE alert', () => {
  const active = session({ leaseExpiresAt: '2026-12-16T13:00:00.000Z' });
  const expired = session({ leaseExpiresAt: '2026-12-16T11:00:00.000Z' });
  const serverTime = '2026-12-16T12:00:00.000Z';
  assert.equal(releaseNeedsConfirm(active, serverTime), true);
  assert.equal(releaseNeedsConfirm(expired, serverTime), false);
  assert.equal(releaseNeedsConfirm(active, serverTime, 'LEASE_EXPIRED'), true);
  assert.equal(releaseNeedsConfirm(expired, serverTime, 'HOLDER_STALE'), true);
});

test('session actions and activity labels follow state rules', () => {
  assert.deepEqual(availableSessionActions('BUILDING', null), {
    release: true,
    resume: false,
    drop: true,
  });
  assert.deepEqual(availableSessionActions('BLOCKED', 'READY_FOR_REVIEW'), {
    release: false,
    resume: true,
    drop: true,
  });
  assert.deepEqual(availableSessionActions('BLOCKED', 'DROPPED'), {
    release: false,
    resume: false,
    drop: true,
  });
  assert.deepEqual(availableSessionActions('DONE', null), {
    release: false,
    resume: false,
    drop: false,
  });
  assert.deepEqual(availableSessionActions('DROPPED', null), {
    release: false,
    resume: false,
    drop: false,
  });
  for (const activity of ['WORKING', 'STALE', 'WAITING', 'IDLE'] as const) {
    assert.equal(activityLabel(activity).includes('đã đóng'), false, activity);
  }
  assert.equal(activityLabel('IDLE'), 'Nghỉ');
});
