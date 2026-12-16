export type Role = 'WORKER' | 'REVIEWER';

export interface RoleView {
  label: string;
  badgeClass: string;
  textClass: string;
}

export const ROLE_VIEW: Record<Role, RoleView> = {
  WORKER: {
    label: 'Worker',
    badgeClass: 'border-blue-600 bg-blue-50 text-blue-700',
    textClass: 'text-blue-700',
  },
  REVIEWER: {
    label: 'Reviewer',
    badgeClass: 'border-purple-600 bg-purple-50 text-purple-700',
    textClass: 'text-purple-700',
  },
};

export function isRole(value: unknown): value is Role {
  return value === 'WORKER' || value === 'REVIEWER';
}

export function roleView(role: string): RoleView {
  return isRole(role)
    ? ROLE_VIEW[role]
    : { label: role, badgeClass: 'border-slate-500 bg-slate-50 text-slate-700', textClass: 'text-slate-700' };
}

export function consentQuestion(clientName: string, role: string): string {
  return `Cho ${clientName} kết nối với vai trò ${roleView(role).label}?`;
}

export function isSafeLoginRedirect(url: string): boolean {
  return /^\/connect\/consent\?req_id=[A-Za-z0-9_-]+$/.test(url);
}

export function isSafeConsentRedirect(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' || parsed.protocol === 'http:';
}

interface ApiErrorShape {
  error?: string;
  retryAfterMinutes?: number;
  retryAfterSeconds?: number;
}

function readError(payload: unknown): ApiErrorShape {
  if (typeof payload !== 'object' || payload === null) return {};
  const record = payload as Record<string, unknown>;
  const result: ApiErrorShape = {};
  if (typeof record.error === 'string') result.error = record.error;
  if (typeof record.retryAfterMinutes === 'number') result.retryAfterMinutes = record.retryAfterMinutes;
  if (typeof record.retryAfterSeconds === 'number') result.retryAfterSeconds = record.retryAfterSeconds;
  return result;
}

function minutesFrom(payload: unknown): number {
  const error = readError(payload);
  if (typeof error.retryAfterMinutes === 'number') return Math.max(1, Math.ceil(error.retryAfterMinutes));
  if (typeof error.retryAfterSeconds === 'number') return Math.max(1, Math.ceil(error.retryAfterSeconds / 60));
  return 1;
}

export const EXPIRED_MESSAGE =
  'Yêu cầu đã hết hạn sau 10 phút. Hãy kết nối lại từ Antigravity.';

export function loginErrorMessage(status: number, payload: unknown): string {
  const error = readError(payload);
  if (status === 429 || error.error === 'rate_limited') {
    return `Đăng nhập bị khóa tạm thời. Vui lòng thử lại sau ${minutesFrom(payload)} phút.`;
  }
  if (status === 410 || status === 404 || error.error === 'request_expired') {
    return EXPIRED_MESSAGE;
  }
  if (status === 401 || error.error === 'invalid_credentials') {
    return 'Sai mật khẩu hoặc tên đăng nhập.';
  }
  return 'Không thể đăng nhập. Hãy thử lại.';
}

export function consentErrorMessage(status: number, payload: unknown): string {
  const error = readError(payload);
  if (status === 410 || status === 404 || error.error === 'request_expired') {
    return EXPIRED_MESSAGE;
  }
  if (status === 401 || status === 403 || error.error === 'invalid_session') {
    return 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Hãy kết nối lại từ Antigravity.';
  }
  if (status === 429 || error.error === 'rate_limited') {
    return `Đăng nhập bị khóa tạm thời. Vui lòng thử lại sau ${minutesFrom(payload)} phút.`;
  }
  return 'Không thể gửi quyết định. Hãy thử lại.';
}
