export type ChangeState =
  | 'READY_TO_BUILD'
  | 'BUILDING'
  | 'READY_FOR_REVIEW'
  | 'REVIEWING'
  | 'CHANGES_REQUESTED'
  | 'OWNER_FEEDBACK'
  | 'FIXING'
  | 'APPROVED'
  | 'IN_UAT'
  | 'RELEASE_PR'
  | 'BLOCKED'
  | 'DONE'
  | 'DROPPED';

export type AgentRole = 'WORKER' | 'REVIEWER';
export type Activity = 'WORKING' | 'STALE' | 'WAITING' | 'IDLE';
export type AlertKind =
  | 'CHANGE_BLOCKED'
  | 'LEASE_EXPIRED'
  | 'OWNER_ACTION_REQUIRED'
  | 'HOLDER_STALE'
  | 'HIGH_REJECT_STREAK'
  | 'QUEUE_UNATTENDED';
export type AlertReason = 'SILENT' | 'GRANT_REVOKED' | 'NO_AGENT' | 'AGENTS_BUSY' | null;
export type AlertSeverity = 'critical' | 'warning';

export interface Untrusted {
  untrusted: true;
  text: string;
}

export interface ProjectRef {
  id: string;
  slug: string;
  name: string;
}

export interface HolderView {
  agentId: string;
  role: AgentRole;
  hostname: string;
  workspace: string;
  lastSeenAt: string;
  grantRevoked: boolean;
}

export interface SessionView {
  id: string;
  project: ProjectRef;
  changeName: string;
  branch: string;
  state: ChangeState;
  round: number;
  expectedSha: string;
  reportFile: string | null;
  summary: Untrusted | null;
  consecutiveRejects: number;
  resumeState: ChangeState | null;
  blockReason: Untrusted | null;
  progressNote: Untrusted | null;
  progressUpdatedAt: string | null;
  readyAt: string;
  updatedAt: string;
  leaseExpiresAt: string | null;
  holder: HolderView | null;
}

export interface AgentView {
  id: string;
  grantId: string;
  role: AgentRole;
  hostname: string;
  workspace: string;
  project: ProjectRef | null;
  lastSeenAt: string;
  activity: Activity;
  session: SessionView | null;
  waitChangeName: string | null;
}

export interface AlertView {
  kind: AlertKind;
  severity: AlertSeverity;
  since: string;
  reason: AlertReason;
  session: SessionView;
}

export interface GrantView {
  id: string;
  clientName: string;
  username: string;
  role: AgentRole;
  agentCount: number;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface EventView {
  id: string;
  event: string;
  fromState: ChangeState | null;
  toState: ChangeState;
  round: number;
  commitSha: string | null;
  reportFile: string | null;
  summary: Untrusted | null;
  agentId: string | null;
  createdAt: string;
}

export interface Overview {
  serverTime: string;
  stopRuleRounds: number;
  counts: {
    activeSessions: number;
    workingAgents: number;
    waitingAgents: number;
    ownerPending: number;
    criticalAlerts: number;
    warningAlerts: number;
  };
  truncated: {
    projects: boolean;
    agents: boolean;
    sessions: boolean;
    alerts: boolean;
    grants: boolean;
  };
  projects: ProjectRef[];
  agents: AgentView[];
  sessions: SessionView[];
  alerts: AlertView[];
  grants: GrantView[];
}

export interface SessionDetail {
  serverTime: string;
  stopRuleRounds: number;
  session: SessionView;
  alerts: AlertView[];
  events: EventView[];
}

export const REFRESH_INTERVAL_MS = 5000;
export const NETWORK_ERROR_MESSAGE =
  'Không thể kết nối tới máy chủ. Kiểm tra mạng rồi thử lại.';
export const SESSION_CHANGED_MESSAGE =
  'Change vừa thay đổi. Dữ liệu đã được tải lại, hãy kiểm tra rồi quyết định lại.';

// --- Refresh schedule (tab visibility) ---

export type Visibility = 'visible' | 'hidden';

export interface RefreshPlan {
  visibility: Visibility;
  lastRefreshAt: number | null;
  refreshNow: boolean;
}

export function initialRefreshPlan(visibility: Visibility): RefreshPlan {
  return { visibility, lastRefreshAt: null, refreshNow: visibility === 'visible' };
}

export function shouldRefresh(plan: RefreshPlan, now: number): boolean {
  if (plan.visibility !== 'visible') return false;
  if (plan.refreshNow || plan.lastRefreshAt === null) return true;
  return now - plan.lastRefreshAt >= REFRESH_INTERVAL_MS;
}

export function nextRefreshAt(plan: RefreshPlan): number | null {
  if (plan.visibility !== 'visible') return null;
  if (plan.refreshNow || plan.lastRefreshAt === null) return null;
  return plan.lastRefreshAt + REFRESH_INTERVAL_MS;
}

export function markRefreshed(plan: RefreshPlan, now: number): RefreshPlan {
  return { ...plan, lastRefreshAt: now, refreshNow: false };
}

export function setVisibility(plan: RefreshPlan, visibility: Visibility): RefreshPlan {
  if (visibility === plan.visibility) return plan;
  return { ...plan, visibility, refreshNow: visibility === 'visible' };
}

// --- Write lock (double-click guard) ---

export interface WriteState {
  inFlight: string | null;
}

export const IDLE_WRITE: WriteState = { inFlight: null };

export function beginWrite(state: WriteState, action: string): { state: WriteState; started: boolean } {
  if (state.inFlight !== null) return { state, started: false };
  return { state: { inFlight: action }, started: true };
}

export function endWrite(): WriteState {
  return { inFlight: null };
}

// --- Action snapshot and expected payload ---

export interface Expected {
  state: ChangeState;
  round: number;
  holderId: string | null;
}

export interface ActionSnapshot {
  sessionId: string;
  changeName: string;
  expected: Expected;
  session: SessionView;
}

export function expectedFor(
  session: Pick<SessionView, 'state' | 'round' | 'holder'>,
): Expected {
  return {
    state: session.state,
    round: session.round,
    holderId: session.holder ? session.holder.agentId : null,
  };
}

export function snapshotAction(session: SessionView): ActionSnapshot {
  return {
    sessionId: session.id,
    changeName: session.changeName,
    expected: expectedFor(session),
    session,
  };
}

export type SessionAction = 'release' | 'resume' | 'drop';

export function buildActionBody(
  action: SessionAction,
  snapshot: ActionSnapshot,
  reason?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = { expected: snapshot.expected };
  if (action === 'resume' || action === 'drop') {
    body.reason = (reason ?? '').trim();
  } else if (reason !== undefined && reason.trim().length > 0) {
    body.reason = reason.trim();
  }
  return body;
}

export interface ReasonCheck {
  ok: boolean;
  error: string | null;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function validateReason(value: string, required: boolean): ReasonCheck {
  if (CONTROL_CHARS.test(value)) return { ok: false, error: 'Lý do không được chứa ký tự điều khiển.' };
  const trimmed = value.trim();
  if (required && trimmed.length === 0) return { ok: false, error: 'Vui lòng nhập lý do.' };
  if (trimmed.length > 500) return { ok: false, error: 'Lý do tối đa 500 ký tự.' };
  return { ok: true, error: null };
}

export function isLeaseActive(session: Pick<SessionView, 'leaseExpiresAt'>, serverTime: string): boolean {
  if (!session.leaseExpiresAt) return false;
  const expires = Date.parse(session.leaseExpiresAt);
  const now = Date.parse(serverTime);
  return Number.isFinite(expires) && Number.isFinite(now) && expires > now;
}

export function overviewPath(project: string, includeFinished: boolean): string {
  const params = new URLSearchParams();
  if (project.length > 0) params.set('project', project);
  if (includeFinished) params.set('includeFinished', '1');
  const query = params.toString();
  return query.length > 0 ? `/api/admin/overview?${query}` : '/api/admin/overview';
}

// --- Time labels based on serverTime ---

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} giây`;
  const totalMinutes = Math.floor(seconds / 60);
  if (totalMinutes < 24 * 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours === 0) return `${minutes} phút`;
    if (minutes === 0) return `${hours} giờ`;
    return `${hours} giờ ${minutes} phút`;
  }
  return `${Math.floor(totalMinutes / (24 * 60))} ngày`;
}

export function elapsedLabel(iso: string, serverTime: string): string {
  const from = Date.parse(iso);
  const now = Date.parse(serverTime);
  if (!Number.isFinite(from) || !Number.isFinite(now)) return '';
  const diff = now - from;
  if (diff < 5000) return 'vừa xong';
  return `${formatDuration(diff)} trước`;
}

export function remainingLabel(iso: string, serverTime: string): string {
  const until = Date.parse(iso);
  const now = Date.parse(serverTime);
  if (!Number.isFinite(until) || !Number.isFinite(now)) return '';
  const diff = until - now;
  if (diff <= 0) return 'đã hết hạn';
  return `còn ${formatDuration(diff)}`;
}

export function clockLabel(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// --- Login errors ---

interface ApiErrorShape {
  error?: string;
  retryAfterMinutes?: number;
  retryAfterSeconds?: number;
  expectedOrigin?: string;
}

function readError(payload: unknown): ApiErrorShape {
  if (typeof payload !== 'object' || payload === null) return {};
  const record = payload as Record<string, unknown>;
  const result: ApiErrorShape = {};
  if (typeof record.error === 'string') result.error = record.error;
  if (typeof record.retryAfterMinutes === 'number') result.retryAfterMinutes = record.retryAfterMinutes;
  if (typeof record.retryAfterSeconds === 'number') result.retryAfterSeconds = record.retryAfterSeconds;
  if (typeof record.expectedOrigin === 'string') result.expectedOrigin = record.expectedOrigin;
  return result;
}

function minutesFrom(payload: unknown): number {
  const error = readError(payload);
  if (typeof error.retryAfterMinutes === 'number') return Math.max(1, Math.ceil(error.retryAfterMinutes));
  if (typeof error.retryAfterSeconds === 'number') return Math.max(1, Math.ceil(error.retryAfterSeconds / 60));
  return 1;
}

export interface AdminLoginError {
  message: string;
  expectedOrigin: string | null;
}

export function adminLoginErrorMessage(status: number, payload: unknown): AdminLoginError {
  const error = readError(payload);
  if (status === 0) {
    return { message: NETWORK_ERROR_MESSAGE, expectedOrigin: null };
  }
  if (status === 429 || error.error === 'rate_limited') {
    return {
      message: `Đăng nhập bị khóa tạm thời. Vui lòng thử lại sau ${minutesFrom(payload)} phút.`,
      expectedOrigin: null,
    };
  }
  if (status === 403 || error.error === 'origin_not_allowed') {
    const expectedOrigin = error.expectedOrigin ?? null;
    return {
      message:
        expectedOrigin !== null
          ? `Bạn đang mở sai địa chỉ. Hãy mở dashboard tại ${expectedOrigin}.`
          : 'Bạn đang mở sai địa chỉ. Hãy mở dashboard bằng địa chỉ đã cấu hình.',
      expectedOrigin,
    };
  }
  if (status === 401 || error.error === 'invalid_credentials') {
    return { message: 'Sai mật khẩu hoặc tên đăng nhập.', expectedOrigin: null };
  }
  if (status === 400 || error.error === 'invalid_request') {
    return { message: 'Vui lòng nhập tên đăng nhập và mật khẩu.', expectedOrigin: null };
  }
  return { message: 'Không thể đăng nhập. Hãy thử lại.', expectedOrigin: null };
}

// --- Session action errors ---

export interface ActionError {
  kind: 'session_changed' | 'invalid_state' | 'unauthorized' | 'network' | 'error';
  message: string;
  reload: boolean;
  closeDialog: boolean;
}

export function actionError(status: number, payload: unknown): ActionError {
  const error = readError(payload);
  if (status === 0) {
    return { kind: 'network', message: NETWORK_ERROR_MESSAGE, reload: false, closeDialog: false };
  }
  if (status === 401) {
    return {
      kind: 'unauthorized',
      message: 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.',
      reload: false,
      closeDialog: false,
    };
  }
  if (status === 409 && error.error === 'session_changed') {
    return {
      kind: 'session_changed',
      message: SESSION_CHANGED_MESSAGE,
      reload: true,
      closeDialog: true,
    };
  }
  if (status === 409 && error.error === 'invalid_state') {
    return {
      kind: 'invalid_state',
      message: 'Trạng thái change không cho phép thao tác này. Dữ liệu đã được tải lại.',
      reload: true,
      closeDialog: true,
    };
  }
  if (status === 404 || error.error === 'not_found') {
    return {
      kind: 'error',
      message: 'Không tìm thấy dữ liệu. Dữ liệu đã được tải lại.',
      reload: true,
      closeDialog: true,
    };
  }
  return {
    kind: 'error',
    message: 'Không thể thực hiện thao tác. Hãy thử lại.',
    reload: false,
    closeDialog: false,
  };
}

// --- Change stages ---

export const STAGE_NAMES = [
  '1. Xây dựng',
  '2. Kiểm duyệt',
  '3. Nghiệm thu UAT',
  '4. Phát hành',
  '5. Hoàn tất',
] as const;

export interface StageInfo {
  stage: number | null;
  stages: readonly string[];
  branch: 'main' | 'fix' | 'blocked' | 'dropped';
  kitStep: string;
  statusLabel: string;
  turnLabel: string;
}

const STAGE_TABLE: Record<ChangeState, StageInfo> = {
  READY_TO_BUILD: {
    stage: 1,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Bước 3',
    statusLabel: 'Chờ Worker nhận code',
    turnLabel: 'Worker',
  },
  BUILDING: {
    stage: 1,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Bước 4–5',
    statusLabel: 'Worker đang code',
    turnLabel: 'Worker (đang giữ)',
  },
  READY_FOR_REVIEW: {
    stage: 2,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Bước 5 xong',
    statusLabel: 'Chờ Reviewer duyệt',
    turnLabel: 'Reviewer',
  },
  REVIEWING: {
    stage: 2,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Bước 6',
    statusLabel: 'Reviewer đang duyệt',
    turnLabel: 'Reviewer (đang giữ)',
  },
  CHANGES_REQUESTED: {
    stage: 1,
    stages: STAGE_NAMES,
    branch: 'fix',
    kitStep: 'Bước 6 → 7',
    statusLabel: 'Chờ Worker sửa theo review',
    turnLabel: 'Worker',
  },
  OWNER_FEEDBACK: {
    stage: 1,
    stages: STAGE_NAMES,
    branch: 'fix',
    kitStep: 'Bước 10a',
    statusLabel: 'Chờ Worker sửa góp ý UAT',
    turnLabel: 'Worker',
  },
  FIXING: {
    stage: 1,
    stages: STAGE_NAMES,
    branch: 'fix',
    kitStep: 'Bước 7 → 5',
    statusLabel: 'Worker đang sửa',
    turnLabel: 'Worker (đang giữ)',
  },
  APPROVED: {
    stage: 3,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Bước 8',
    statusLabel: 'Đã duyệt — chờ Owner cho merge UAT',
    turnLabel: 'Owner',
  },
  IN_UAT: {
    stage: 3,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Bước 9–10',
    statusLabel: 'Đang UAT trên nhánh merge',
    turnLabel: 'Owner',
  },
  RELEASE_PR: {
    stage: 4,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Bước 10b',
    statusLabel: 'Chờ Owner merge PR phát hành',
    turnLabel: 'Owner',
  },
  DONE: {
    stage: 5,
    stages: STAGE_NAMES,
    branch: 'main',
    kitStep: 'Kết thúc',
    statusLabel: 'Đã hoàn tất',
    turnLabel: 'Không',
  },
  BLOCKED: {
    stage: null,
    stages: STAGE_NAMES,
    branch: 'blocked',
    kitStep: 'Bị kẹt / Stop rule',
    statusLabel: 'Bị chặn — cần Owner xử lý',
    turnLabel: 'Owner',
  },
  DROPPED: {
    stage: null,
    stages: STAGE_NAMES,
    branch: 'dropped',
    kitStep: 'Kết thúc',
    statusLabel: 'Đã hủy',
    turnLabel: 'Không',
  },
};

export function stageFor(state: ChangeState): StageInfo {
  return STAGE_TABLE[state];
}

export function stateLabel(state: ChangeState): string {
  return STAGE_TABLE[state].statusLabel;
}

export function isFixLoopState(state: ChangeState): boolean {
  return (
    state === 'CHANGES_REQUESTED' ||
    state === 'OWNER_FEEDBACK' ||
    state === 'FIXING'
  );
}

export function roundLabel(state: ChangeState, round: number): string {
  if (isFixLoopState(state) || round > 1) return `Sửa (Round ${round})`;
  return `Round ${round}`;
}

export function isHoldingState(state: ChangeState): boolean {
  return state === 'BUILDING' || state === 'FIXING' || state === 'REVIEWING';
}

export function isFinishedState(state: ChangeState): boolean {
  return state === 'DONE' || state === 'DROPPED';
}

export function ownerGuidance(state: ChangeState): string | null {
  if (state === 'APPROVED') {
    return 'Hãy nói với cửa sổ Reviewer để merge nhánh change vào nhánh merge nhằm chuẩn bị UAT.';
  }
  if (state === 'IN_UAT') {
    return 'Hãy thử nghiệm trên nhánh merge. Nếu cần sửa, nói với cửa sổ Reviewer ghi góp ý vào feedback.md và commit lên nhánh change qua skill owner-feedback.';
  }
  if (state === 'RELEASE_PR') {
    return 'Hãy merge PR phát hành. Nếu cần thay đổi, nói với cửa sổ Reviewer ghi góp ý vào feedback.md và commit lên nhánh change qua skill owner-feedback.';
  }
  return null;
}

function roleLabel(role: AgentRole): string {
  return role === 'WORKER' ? 'Worker' : 'Reviewer';
}

export function activityLabel(activity: Activity): string {
  switch (activity) {
    case 'WORKING':
      return 'Đang làm việc';
    case 'STALE':
      return 'Mất tín hiệu khi giữ việc';
    case 'WAITING':
      return 'Đang trực chờ lượt';
    case 'IDLE':
      return 'Nghỉ';
  }
}

// --- Alert content ---

export interface AlertContent {
  title: string;
  message: string;
}

function waitingRole(session: SessionView): string {
  return session.state === 'READY_FOR_REVIEW' ? 'Reviewer' : 'Worker';
}

export function alertContent(alert: AlertView, stopRuleRounds: number): AlertContent {
  const session = alert.session;
  switch (alert.kind) {
    case 'CHANGE_BLOCKED': {
      const reason = session.blockReason ? `: ${oneLine(session.blockReason.text)}` : '';
      const resume =
        session.resumeState === null
          ? ''
          : `; trạng thái quay lại: ${stateLabel(session.resumeState)}`;
      return {
        title: 'Change bị kẹt',
        message: `Change bị chặn${reason}${resume}; kiểm tra Git rồi Cho chạy tiếp hoặc Hủy change.`,
      };
    }
    case 'LEASE_EXPIRED':
      return {
        title: 'Lease quá hạn',
        message: 'Phiên giữ việc đã quá hạn lease mà chưa bàn giao.',
      };
    case 'OWNER_ACTION_REQUIRED': {
      const step =
        session.state === 'APPROVED'
          ? 'cho merge để UAT'
          : session.state === 'IN_UAT'
            ? 'thử trên nhánh merge'
            : 'merge PR phát hành';
      return {
        title: 'Cần Owner xử lý',
        message: `Đang chờ Owner ${step}.`,
      };
    }
    case 'HOLDER_STALE': {
      if (alert.reason === 'GRANT_REVOKED') {
        return {
          title: 'Cửa sổ mất quyền kết nối',
          message: 'Cửa sổ giữ việc không còn quyền kết nối.',
        };
      }
      const hostname = session.holder ? session.holder.hostname : 'không rõ';
      return {
        title: 'Cửa sổ giữ việc im lặng',
        message: `Cửa sổ trên máy ${hostname} đã im lặng quá 30 phút; kiểm tra cửa sổ trước khi gỡ lease.`,
      };
    }
    case 'HIGH_REJECT_STREAK':
      return {
        title: 'Bị trả lại nhiều vòng liên tiếp',
        message: `Đã bị Reviewer trả lại ${session.consecutiveRejects}/${stopRuleRounds} vòng liên tiếp — thêm 1 vòng trả lại nữa sẽ tự động bị khóa BLOCKED`,
      };
    case 'QUEUE_UNATTENDED': {
      const role = waitingRole(session);
      if (alert.reason === 'AGENTS_BUSY') {
        return {
          title: 'Hàng chờ không có cửa sổ rảnh',
          message: `Các cửa sổ ${role} đang bận change khác — chờ họ xong, hoặc mở thêm cửa sổ.`,
        };
      }
      return {
        title: 'Không có cửa sổ trực chờ',
        message: `Không có cửa sổ ${role} nào mở trực — cần mở cửa sổ Antigravity tương ứng.`,
      };
    }
  }
}

export function agentRoleLabel(role: AgentRole): string {
  return roleLabel(role);
}

// --- Dashboard layout helpers ---

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export interface HeaderBadge {
  tone: 'gray' | 'red' | 'yellow' | 'green';
  label: string;
}

export function headerBadge(input: {
  hasOverview: boolean;
  offline: boolean;
  criticalAlerts: number;
  warningAlerts: number;
}): HeaderBadge | null {
  if (!input.hasOverview) return null;
  if (input.offline) return { tone: 'gray', label: 'Mất kết nối' };
  const total = input.criticalAlerts + input.warningAlerts;
  if (total > 0) {
    return {
      tone: input.criticalAlerts > 0 ? 'red' : 'yellow',
      label: `${total} cảnh báo`,
    };
  }
  return { tone: 'green', label: 'Ổn định' };
}

export function isEmptySystem(
  overview: Pick<Overview, 'projects' | 'agents' | 'sessions' | 'grants'>,
): boolean {
  return (
    overview.projects.length === 0 &&
    overview.agents.length === 0 &&
    overview.sessions.length === 0 &&
    overview.grants.length === 0
  );
}

export interface CountTile {
  key: string;
  label: string;
  value: number;
  detail: string | null;
}

export function countTiles(counts: Overview['counts']): CountTile[] {
  const total = counts.criticalAlerts + counts.warningAlerts;
  return [
    { key: 'active', label: 'Đang chạy', value: counts.activeSessions, detail: null },
    { key: 'working', label: 'Agent bận', value: counts.workingAgents, detail: null },
    { key: 'waiting', label: 'Trực chờ', value: counts.waitingAgents, detail: null },
    { key: 'owner', label: 'Chờ bạn', value: counts.ownerPending, detail: null },
    {
      key: 'alerts',
      label: 'Cảnh báo',
      value: total,
      detail:
        total > 0 ? `${counts.criticalAlerts} nghiêm trọng · ${counts.warningAlerts} cảnh báo` : null,
    },
  ];
}

export type DashboardTab = 'change' | 'agent' | 'connections';

export interface TabCount {
  value: number;
  plus: boolean;
  label: string;
}

export function formatTabCount(value: number, plus: boolean): string {
  return plus ? `${value}+` : String(value);
}

export function groupAgents(agents: readonly AgentView[]): {
  active: AgentView[];
  idle: AgentView[];
} {
  const active: AgentView[] = [];
  const idle: AgentView[] = [];
  for (const agent of agents) {
    if (agent.activity === 'IDLE') idle.push(agent);
    else active.push(agent);
  }
  return { active, idle };
}

export function groupGrants(grants: readonly GrantView[]): {
  active: GrantView[];
  revoked: GrantView[];
} {
  const active: GrantView[] = [];
  const revoked: GrantView[] = [];
  for (const grant of grants) {
    if (grant.revokedAt === null) active.push(grant);
    else revoked.push(grant);
  }
  return { active, revoked };
}

export function tabCounts(overview: Overview): Record<DashboardTab, TabCount> {
  const agents = groupAgents(overview.agents);
  const grants = groupGrants(overview.grants);
  const hasIdle = agents.idle.length > 0;
  const hasRevoked = grants.revoked.length > 0;
  const agentPlus = overview.truncated.agents && !hasIdle;
  const connectionPlus = overview.truncated.grants && !hasRevoked;
  return {
    change: {
      value: overview.counts.activeSessions,
      plus: false,
      label: formatTabCount(overview.counts.activeSessions, false),
    },
    agent: {
      value: agents.active.length,
      plus: agentPlus,
      label: formatTabCount(agents.active.length, agentPlus),
    },
    connections: {
      value: grants.active.length,
      plus: connectionPlus,
      label: formatTabCount(grants.active.length, connectionPlus),
    },
  };
}

export interface SessionActions {
  release: boolean;
  resume: boolean;
  drop: boolean;
}

export function availableSessionActions(
  state: ChangeState,
  resumeState: ChangeState | null,
): SessionActions {
  return {
    release: isHoldingState(state),
    resume:
      state === 'BLOCKED' &&
      resumeState !== null &&
      resumeState !== 'BLOCKED' &&
      resumeState !== 'DONE' &&
      resumeState !== 'DROPPED',
    drop: !isFinishedState(state),
  };
}

export function releaseNeedsConfirm(
  session: Pick<SessionView, 'leaseExpiresAt'>,
  serverTime: string,
  alertKind?: AlertKind | null,
): boolean {
  if (alertKind === 'HOLDER_STALE') return true;
  return isLeaseActive(session, serverTime);
}

export function showRoundBadge(state: ChangeState, round: number): boolean {
  return isFixLoopState(state) || round > 1;
}

export function turnText(state: ChangeState): string | null {
  if (isFinishedState(state)) return null;
  return stageFor(state).turnLabel;
}

export function sessionActorText(
  session: Pick<SessionView, 'state' | 'holder'>,
): string | null {
  if (isFinishedState(session.state)) return null;
  if (session.holder) {
    return `${agentRoleLabel(session.holder.role)} · ${session.holder.hostname}`;
  }
  return turnText(session.state);
}

export function rowNote(
  session: Pick<SessionView, 'blockReason' | 'progressNote'>,
): Untrusted | null {
  return session.blockReason ?? session.progressNote;
}

export function workspaceBase(workspace: string): string {
  const trimmed = workspace.replace(/[\\/]+$/, '');
  if (trimmed.length === 0) return workspace;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? trimmed;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export type StageTone = 'pending' | 'passed' | 'current' | 'fix' | 'blocked' | 'dropped';

export interface StageSegment {
  stage: number;
  name: string;
  fullName: string;
  tone: StageTone;
  ariaLabel: string;
}

export interface StageBarView {
  segments: StageSegment[];
  ariaLabel: string;
}

function shortStageName(fullName: string): string {
  return fullName.replace(/^\d+\.\s*/, '');
}

export function stageBar(state: ChangeState, resumeState: ChangeState | null = null): StageBarView {
  const info = stageFor(state);
  let target: number | null = info.stage;
  let blocked = false;
  if (state === 'BLOCKED') {
    target = null;
    if (resumeState !== null && resumeState !== 'DROPPED') {
      const resumeStage = stageFor(resumeState).stage;
      if (resumeStage !== null) {
        target = resumeStage;
        blocked = true;
      }
    }
  }
  const segments: StageSegment[] = STAGE_NAMES.map((fullName, index) => {
    const stage = index + 1;
    const name = shortStageName(fullName);
    let tone: StageTone = 'pending';
    if (target !== null) {
      if (stage < target) {
        tone = 'passed';
      } else if (stage === target) {
        if (blocked) tone = 'blocked';
        else if (info.branch === 'fix') tone = 'fix';
        else if (info.branch === 'dropped') tone = 'dropped';
        else tone = 'current';
      }
    }
    const ariaLabel =
      blocked && stage === target
        ? `Bị chặn ở chặng ${stage}/5: ${name}`
        : `Chặng ${stage}/5: ${name}`;
    return { stage, name, fullName, tone, ariaLabel };
  });
  const targetName = target !== null ? shortStageName(STAGE_NAMES[target - 1] ?? '') : '';
  const ariaLabel =
    target === null
      ? 'Chưa xác định chặng'
      : blocked
        ? `Bị chặn ở chặng ${target}/5: ${targetName}`
        : `Chặng ${target}/5: ${targetName}`;
  return { segments, ariaLabel };
}

export type AlertActionKind = 'release' | 'open';

export function alertActionKind(kind: AlertKind): AlertActionKind {
  return kind === 'LEASE_EXPIRED' || kind === 'HOLDER_STALE' ? 'release' : 'open';
}

export const EVENT_LABELS: Record<string, string> = {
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

export function eventLabel(event: string): string {
  return EVENT_LABELS[event] ?? 'Sự kiện khác';
}

export function eventActorName(
  agentId: string | null,
  agents: readonly AgentView[],
  holder: Pick<HolderView, 'agentId' | 'role' | 'hostname'> | null,
): string {
  if (agentId === null) return 'Admin / Hệ thống';
  const agent = agents.find((item) => item.id === agentId);
  if (agent) return `${agentRoleLabel(agent.role)} · ${agent.hostname}`;
  if (holder && holder.agentId === agentId) {
    return `${agentRoleLabel(holder.role)} · ${holder.hostname}`;
  }
  return 'Agent';
}

export const EVENT_PAGE_SIZE = 10;

export function visibleEvents<T>(events: readonly T[], showAll: boolean): readonly T[] {
  return showAll ? events : events.slice(0, EVENT_PAGE_SIZE);
}

export type EscapeTarget = 'dialog' | 'drawer' | null;

export function escapeTarget(input: {
  dialogOpen: boolean;
  drawerOpen: boolean;
  busy: boolean;
  isComposing: boolean;
}): EscapeTarget {
  if (input.busy || input.isComposing) return null;
  if (input.dialogOpen) return 'dialog';
  if (input.drawerOpen) return 'drawer';
  return null;
}

export type NoticeKind = 'success' | 'error';

export interface NoticeState {
  kind: NoticeKind;
  text: string;
}

export const NOTICE_DISMISS_MS = 4000;

export function noticeAutoDismissMs(kind: NoticeKind): number | null {
  return kind === 'success' ? NOTICE_DISMISS_MS : null;
}

export function errorDestination(info: ActionError, dialogOpen: boolean): 'dialog' | 'notice' {
  if (!dialogOpen || info.closeDialog) return 'notice';
  return 'dialog';
}
