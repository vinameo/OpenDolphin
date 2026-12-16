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
  const minutes = Math.floor(seconds / 60);
  if (minutes < 24 * 60) return `${minutes} phút`;
  return `${Math.floor(minutes / (24 * 60))} ngày`;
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
      return 'Nghỉ / Đã đóng cửa sổ';
  }
}

// --- Alert content ---

export interface AlertContent {
  title: string;
  message: string;
  action: string;
}

function waitingRole(session: SessionView): string {
  return session.state === 'READY_FOR_REVIEW' ? 'Reviewer' : 'Worker';
}

export function alertContent(alert: AlertView, stopRuleRounds: number): AlertContent {
  const session = alert.session;
  switch (alert.kind) {
    case 'CHANGE_BLOCKED': {
      const reason = session.blockReason ? `: ${session.blockReason.text}` : '';
      const resume =
        session.resumeState === null
          ? ''
          : ` Trạng thái quay lại: ${stateLabel(session.resumeState)}.`;
      return {
        title: 'Change bị kẹt',
        message: `Change bị chặn${reason}.${resume}`,
        action: 'Kiểm tra Git rồi bấm "Cho chạy tiếp" hoặc "Hủy change".',
      };
    }
    case 'LEASE_EXPIRED':
      return {
        title: 'Lease quá hạn',
        message: 'Phiên giữ việc đã quá hạn lease mà chưa bàn giao.',
        action: 'Bấm "Gỡ lease" để trả change về hàng chờ.',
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
        action: 'Mở chi tiết change để xem hướng dẫn.',
      };
    }
    case 'HOLDER_STALE': {
      if (alert.reason === 'GRANT_REVOKED') {
        return {
          title: 'Cửa sổ giữ việc không còn quyền kết nối',
          message: 'Cửa sổ đang giữ việc không còn quyền kết nối.',
          action: 'Bấm "Gỡ lease" để trả change về hàng chờ.',
        };
      }
      const hostname = session.holder ? session.holder.hostname : 'không rõ';
      return {
        title: 'Cửa sổ giữ việc im lặng',
        message: `Cửa sổ giữ việc trên máy ${hostname} đã im lặng quá 30 phút không gọi tool hay heartbeat (có thể đang chạy việc dài, đứng chờ hỏi quyền hoặc đã đóng).`,
        action: 'Kiểm tra cửa sổ trước, rồi mới bấm "Gỡ lease".',
      };
    }
    case 'HIGH_REJECT_STREAK':
      return {
        title: 'Bị trả lại nhiều vòng liên tiếp',
        message: `Đã bị Reviewer trả lại ${session.consecutiveRejects}/${stopRuleRounds} vòng liên tiếp — thêm 1 vòng trả lại nữa sẽ tự động bị khóa BLOCKED`,
        action: '',
      };
    case 'QUEUE_UNATTENDED': {
      const role = waitingRole(session);
      if (alert.reason === 'AGENTS_BUSY') {
        return {
          title: 'Hàng chờ không có cửa sổ rảnh',
          message: `Các cửa sổ ${role} đang bận change khác — chờ họ xong, hoặc mở thêm cửa sổ.`,
          action: '',
        };
      }
      return {
        title: 'Không có cửa sổ trực chờ',
        message: `Không có cửa sổ ${role} nào mở trực — cần mở cửa sổ Antigravity tương ứng.`,
        action: '',
      };
    }
  }
}

export function agentRoleLabel(role: AgentRole): string {
  return roleLabel(role);
}
