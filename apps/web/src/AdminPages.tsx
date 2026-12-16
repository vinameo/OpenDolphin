import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  activityLabel,
  agentRoleLabel,
  alertContent,
  adminLoginErrorMessage,
  actionError,
  beginWrite,
  buildActionBody,
  clockLabel,
  elapsedLabel,
  endWrite,
  IDLE_WRITE,
  initialRefreshPlan,
  isFinishedState,
  isHoldingState,
  isLeaseActive,
  markRefreshed,
  nextRefreshAt,
  overviewPath,
  ownerGuidance,
  remainingLabel,
  roundLabel,
  setVisibility,
  shouldRefresh,
  snapshotAction,
  stageFor,
  stateLabel,
  validateReason,
  NETWORK_ERROR_MESSAGE,
  type ActionSnapshot,
  type AdminLoginError,
  type AgentView,
  type AlertView,
  type GrantView,
  type Overview,
  type RefreshPlan,
  type SessionAction,
  type SessionDetail,
  type SessionView,
  type Untrusted,
  type Visibility,
  type WriteState,
} from './dashboard-model';
import { roleView } from './view-model';

interface ApiResult {
  ok: boolean;
  status: number;
  data: unknown;
  networkError: boolean;
}

async function apiFetch(path: string, init: RequestInit = {}): Promise<ApiResult> {
  try {
    const response = await fetch(path, { credentials: 'same-origin', ...init });
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    return { ok: response.ok, status: response.status, data, networkError: false };
  } catch {
    return { ok: false, status: 0, data: null, networkError: true };
  }
}

function postJson(path: string, body: unknown): Promise<ApiResult> {
  return apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readOverview(data: unknown): Overview | null {
  if (
    !isRecord(data) ||
    typeof data.serverTime !== 'string' ||
    !Array.isArray(data.projects) ||
    !Array.isArray(data.agents) ||
    !Array.isArray(data.sessions) ||
    !Array.isArray(data.alerts) ||
    !Array.isArray(data.grants) ||
    !isRecord(data.counts) ||
    !isRecord(data.truncated)
  ) {
    return null;
  }
  return data as unknown as Overview;
}

function readDetail(data: unknown): SessionDetail | null {
  if (
    !isRecord(data) ||
    typeof data.serverTime !== 'string' ||
    !isRecord(data.session) ||
    !Array.isArray(data.alerts) ||
    !Array.isArray(data.events)
  ) {
    return null;
  }
  return data as unknown as SessionDetail;
}

function useWriteGuard() {
  const ref = useRef<WriteState>(IDLE_WRITE);
  const [inFlight, setInFlight] = useState<string | null>(null);
  const start = (action: string): boolean => {
    const attempt = beginWrite(ref.current, action);
    if (!attempt.started) return false;
    ref.current = attempt.state;
    setInFlight(action);
    return true;
  };
  const finish = () => {
    ref.current = endWrite();
    setInFlight(null);
  };
  return { inFlight, start, finish };
}

function ErrorBanner({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 break-words">
      {children}
    </p>
  );
}

function UntrustedText({ value, className = '' }: { value: Untrusted | null; className?: string }) {
  if (value === null) return <span className="text-slate-400">—</span>;
  return <span className={`whitespace-pre-wrap break-words ${className}`}>{value.text}</span>;
}

function RoleBadge({ role, roleLabelText }: { role: 'WORKER' | 'REVIEWER'; roleLabelText: string }) {
  const view = roleView(role);
  return (
    <span className={`inline-block rounded-md border px-2 py-0.5 text-xs font-semibold ${view.badgeClass}`}>
      {roleLabelText}
    </span>
  );
}

export function AdminLoginPage() {
  const [checking, setChecking] = useState(true);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<AdminLoginError | null>(null);
  const { inFlight, start, finish } = useWriteGuard();

  useEffect(() => {
    let cancelled = false;
    void apiFetch('/api/admin/session').then((result) => {
      if (cancelled) return;
      if (result.ok) {
        window.location.replace('/');
        return;
      }
      if (result.networkError) {
        setError(adminLoginErrorMessage(0, null));
      }
      setChecking(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!start('login')) return;
    setError(null);
    try {
      const result = await postJson('/api/admin/login', { username, password });
      if (result.ok) {
        window.location.assign('/');
        return;
      }
      setError(adminLoginErrorMessage(result.networkError ? 0 : result.status, result.data));
    } finally {
      finish();
    }
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center p-6">
      <h1 className="text-2xl font-semibold">OpenDolphin</h1>
      <p className="mt-1 text-sm text-slate-600">Đăng nhập quản trị để mở Dashboard</p>
      {checking ? (
        <p className="mt-4 text-slate-600">Đang tải…</p>
      ) : (
        <>
          {error && (
            <div className="mt-4">
              <ErrorBanner>
                <span>{error.message}</span>
                {error.expectedOrigin && (
                  <span className="mt-2 block">
                    <a
                      className="font-semibold underline break-all"
                      href={error.expectedOrigin}
                      rel="noreferrer"
                    >
                      Mở {error.expectedOrigin}
                    </a>
                  </span>
                )}
              </ErrorBanner>
            </div>
          )}
          <form onSubmit={onSubmit} className="mt-4 space-y-4">
            <label className="block">
              <span className="text-sm font-medium text-slate-700">Tên đăng nhập</span>
              <input
                name="username"
                autoComplete="username"
                maxLength={100}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2.5"
                required
              />
            </label>
            <label className="block">
              <span className="text-sm font-medium text-slate-700">Mật khẩu</span>
              <input
                name="password"
                type="password"
                autoComplete="current-password"
                maxLength={256}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2.5"
                required
              />
            </label>
            <button
              type="submit"
              disabled={inFlight !== null}
              className="min-h-11 w-full rounded-md bg-slate-900 px-4 py-2.5 font-semibold text-white disabled:opacity-60"
            >
              Đăng nhập
            </button>
          </form>
        </>
      )}
    </main>
  );
}

function StageBar({ state }: { state: SessionView['state'] }) {
  const info = stageFor(state);
  return (
    <div className="grid grid-cols-5 gap-1" aria-label="Tiến trình 5 chặng">
      {info.stages.map((name, index) => {
        const step = index + 1;
        const active = info.stage === step;
        const done = info.stage !== null && step < info.stage;
        let tone = 'bg-slate-100 text-slate-500';
        if (active) {
          if (info.branch === 'fix') tone = 'bg-amber-500 text-white';
          else if (info.branch === 'blocked') tone = 'bg-red-600 text-white';
          else if (info.branch === 'dropped') tone = 'bg-slate-600 text-white';
          else tone = 'bg-blue-600 text-white';
        } else if (done) {
          tone = 'bg-blue-500 text-white';
        }
        return (
          <div
            key={name}
            className={`min-w-0 rounded px-1 py-1 text-center text-[10px] leading-tight break-words sm:text-xs ${tone}`}
          >
            {name}
          </div>
        );
      })}
    </div>
  );
}

function AlertCard({
  alert,
  stopRuleRounds,
  serverTime,
  onOpenSession,
}: {
  alert: AlertView;
  stopRuleRounds: number;
  serverTime: string;
  onOpenSession: (sessionId: string) => void;
}) {
  const content = alertContent(alert, stopRuleRounds);
  const critical = alert.severity === 'critical';
  return (
    <article
      className={`rounded-lg border p-3 ${
        critical ? 'border-red-300 bg-red-50' : 'border-amber-300 bg-amber-50'
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`rounded px-2 py-0.5 text-xs font-semibold ${
            critical ? 'bg-red-600 text-white' : 'bg-amber-500 text-white'
          }`}
        >
          {critical ? 'Nghiêm trọng' : 'Cảnh báo'}
        </span>
        <span className="font-semibold break-words">{content.title}</span>
        <span className="text-xs text-slate-600">
          {alert.session.project.slug} / {alert.session.changeName}
        </span>
      </div>
      <p className="mt-2 text-sm text-slate-800 break-words">{content.message}</p>
      {content.action && <p className="mt-1 text-sm text-slate-700 break-words">{content.action}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <span className="text-xs text-slate-600">{elapsedLabel(alert.since, serverTime)}</span>
        <button
          type="button"
          onClick={() => onOpenSession(alert.session.id)}
          className="min-h-9 rounded-md border border-slate-300 bg-white px-3 py-1 text-sm font-medium text-slate-800"
        >
          Xem change
        </button>
      </div>
    </article>
  );
}

function AgentCard({
  agent,
  serverTime,
  onRelease,
  onOpenSession,
  busy,
}: {
  agent: AgentView;
  serverTime: string;
  onRelease: (session: SessionView) => void;
  onOpenSession: (sessionId: string) => void;
  busy: boolean;
}) {
  const role = roleView(agent.role);
  const activityTone =
    agent.activity === 'WORKING'
      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
      : agent.activity === 'STALE'
        ? 'bg-amber-100 text-amber-800 border-amber-300'
        : agent.activity === 'WAITING'
          ? 'bg-blue-100 text-blue-800 border-blue-300'
          : 'bg-slate-100 text-slate-700 border-slate-300';
  return (
    <article className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${activityTone}`}>
          {activityLabel(agent.activity)}
        </span>
        <RoleBadge role={agent.role} roleLabelText={agentRoleLabel(agent.role)} />
        <span className="font-semibold break-all">{agent.hostname}</span>
      </div>
      <p className="mt-1 text-xs text-slate-600 break-all">{agent.workspace}</p>
      <p className="mt-1 text-xs text-slate-600 break-words">
        Project: {agent.project ? `${agent.project.name} (${agent.project.slug})` : '—'}
      </p>
      <p className="mt-1 text-xs text-slate-600">
        {agent.activity === 'STALE'
          ? `Im lặng từ ${elapsedLabel(agent.lastSeenAt, serverTime)}`
          : `Lần cuối thấy: ${elapsedLabel(agent.lastSeenAt, serverTime)}`}
      </p>
      {agent.session && (agent.activity === 'WORKING' || agent.activity === 'STALE') && (
        <div className="mt-2 rounded-md bg-slate-50 p-2">
          <p className="text-sm font-medium break-words">
            {agent.session.changeName} · {roundLabel(agent.session.state, agent.session.round)}
          </p>
          <p className="text-xs text-slate-600 break-words">
            {stateLabel(agent.session.state)}
            {agent.session.progressNote && (
              <>
                {' · '}
                <UntrustedText value={agent.session.progressNote} className="inline" />
              </>
            )}
          </p>
          {agent.session.leaseExpiresAt && (
            <p className="mt-1 text-xs text-slate-600">
              Lease: {remainingLabel(agent.session.leaseExpiresAt, serverTime)}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onOpenSession(agent.session!.id)}
              className="min-h-9 rounded-md border border-slate-300 bg-white px-3 py-1 text-sm font-medium text-slate-800"
            >
              Chi tiết
            </button>
            {agent.activity === 'STALE' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onRelease(agent.session!)}
                className="min-h-9 rounded-md bg-amber-600 px-3 py-1 text-sm font-semibold text-white disabled:opacity-60"
              >
                Gỡ lease
              </button>
            )}
          </div>
        </div>
      )}
      {agent.activity === 'WAITING' && (
        <p className="mt-2 text-sm text-slate-700 break-words">
          {agent.waitChangeName === null
            ? `Đang trực hàng chờ chung (Pool)${agent.role === 'REVIEWER' ? ' của Reviewer' : ''}`
            : `Đang trực chờ change ${agent.waitChangeName} (Pinned)`}
        </p>
      )}
      {agent.activity === 'IDLE' && (
        <p className="mt-2 text-xs text-slate-500">
          Vai trò {role.label} · project gần nhất:{' '}
          {agent.project ? agent.project.slug : 'chưa đăng ký'}
        </p>
      )}
    </article>
  );
}

function GrantCard({
  grant,
  serverTime,
  onRevoke,
  busy,
}: {
  grant: GrantView;
  serverTime: string;
  onRevoke: (grant: GrantView) => void;
  busy: boolean;
}) {
  const revoked = grant.revokedAt !== null;
  return (
    <article className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold break-words">{grant.clientName}</span>
        <RoleBadge role={grant.role} roleLabelText={agentRoleLabel(grant.role)} />
        {revoked && (
          <span className="rounded bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-700">
            Đã thu hồi
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-slate-600 break-words">
        Tài khoản: {grant.username} · {grant.agentCount} cửa sổ trực thuộc
      </p>
      <p className="mt-1 text-xs text-slate-600">
        Lần cuối hoạt động: {elapsedLabel(grant.lastSeenAt, serverTime)}
      </p>
      {revoked && grant.revokedAt && (
        <p className="mt-1 text-xs text-slate-600">
          Thu hồi lúc: {elapsedLabel(grant.revokedAt, serverTime)}
        </p>
      )}
      {!revoked && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onRevoke(grant)}
          className="mt-2 min-h-9 rounded-md border border-red-300 bg-red-50 px-3 py-1 text-sm font-semibold text-red-800 disabled:opacity-60"
        >
          Thu hồi
        </button>
      )}
    </article>
  );
}

type DialogState =
  | { kind: 'release'; snapshot: ActionSnapshot }
  | { kind: 'resume'; snapshot: ActionSnapshot }
  | { kind: 'drop'; snapshot: ActionSnapshot }
  | { kind: 'revoke'; grant: GrantView };

function DialogShell({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-t-lg bg-white p-4 shadow-xl sm:rounded-lg"
      >
        <div className="flex items-start justify-between gap-3">
          <h3 className="text-lg font-semibold break-words">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="min-h-9 shrink-0 rounded-md border border-slate-300 px-3 py-1 text-sm text-slate-700"
          >
            Đóng
          </button>
        </div>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}

export function DashboardPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [offline, setOffline] = useState(false);
  const [project, setProject] = useState('');
  const [includeFinished, setIncludeFinished] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [dialogReason, setDialogReason] = useState('');
  const { inFlight, start, finish } = useWriteGuard();
  const requestSeq = useRef(0);
  const planRef = useRef<RefreshPlan>(
    initialRefreshPlan(document.visibilityState === 'visible' ? 'visible' : 'hidden'),
  );

  const loadOverview = useCallback(async () => {
    planRef.current = markRefreshed(planRef.current, Date.now());
    const seq = ++requestSeq.current;
    const result = await apiFetch(overviewPath(project, includeFinished));
    if (seq !== requestSeq.current) return;
    if (result.status === 401) {
      window.location.replace('/login');
      return;
    }
    if (result.networkError) {
      setOffline(true);
      setLoadedOnce(true);
      return;
    }
    if (result.status === 404 && project.length > 0) {
      setProject('');
      return;
    }
    if (!result.ok) {
      setOffline(true);
      setLoadedOnce(true);
      return;
    }
    const parsed = readOverview(result.data);
    if (!parsed) {
      setOffline(true);
      setLoadedOnce(true);
      return;
    }
    setOverview(parsed);
    setOffline(false);
    setLoadedOnce(true);
  }, [project, includeFinished]);

  useEffect(() => {
    let active = true;
    let timer: number | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const schedule = () => {
      if (!active) return;
      stopTimer();
      const at = nextRefreshAt(planRef.current);
      if (at === null) return;
      const delay = Math.max(0, at - Date.now());
      timer = window.setTimeout(() => {
        if (!active) return;
        timer = null;
        refreshIfDue();
      }, delay);
    };
    const refreshIfDue = () => {
      if (!active) return;
      if (shouldRefresh(planRef.current, Date.now())) {
        void loadOverview().then(schedule);
      } else {
        schedule();
      }
    };
    const onVisibilityChange = () => {
      if (!active) return;
      const visibility: Visibility = document.visibilityState === 'visible' ? 'visible' : 'hidden';
      planRef.current = setVisibility(planRef.current, visibility);
      refreshIfDue();
    };
    void loadOverview().then(schedule);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [loadOverview]);

  const loadDetail = useCallback(async (sessionId: string) => {
    setDetailLoading(true);
    setDetailError(null);
    const result = await apiFetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}`);
    if (result.status === 401) {
      window.location.replace('/login');
      return;
    }
    if (!result.ok) {
      setDetailError(
        result.networkError ? NETWORK_ERROR_MESSAGE : 'Không thể tải chi tiết change. Hãy thử lại.',
      );
      setDetailLoading(false);
      return;
    }
    const parsed = readDetail(result.data);
    if (!parsed) {
      setDetailError('Không thể đọc chi tiết change.');
    } else {
      setDetail(parsed);
    }
    setDetailLoading(false);
  }, []);

  function openDetail(sessionId: string) {
    setDetailId(sessionId);
    setDetail(null);
    setDetailError(null);
    void loadDetail(sessionId);
  }

  function closeDetail() {
    setDetailId(null);
    setDetail(null);
    setDetailError(null);
  }

  async function executeSessionAction(
    action: SessionAction,
    snapshot: ActionSnapshot,
    reason?: string,
  ) {
    if (!start(`session:${action}`)) return;
    setDialogError(null);
    setBannerError(null);
    setNotice(null);
    try {
      const body = buildActionBody(action, snapshot, reason);
      const result = await postJson(
        `/api/admin/sessions/${encodeURIComponent(snapshot.sessionId)}/${action}`,
        body,
      );
      if (result.status === 401) {
        window.location.replace('/login');
        return;
      }
      if (result.ok) {
        const done =
          action === 'release'
            ? `Đã gỡ lease cho ${snapshot.changeName}.`
            : action === 'resume'
              ? `Đã cho ${snapshot.changeName} chạy tiếp.`
              : `Đã hủy change ${snapshot.changeName}.`;
        setDialog(null);
        setDialogReason('');
        setNotice(done);
        void loadOverview();
        if (detailId !== null) void loadDetail(detailId);
        return;
      }
      const info = actionError(result.networkError ? 0 : result.status, result.data);
      if (info.kind === 'unauthorized') {
        window.location.replace('/login');
        return;
      }
      if (info.kind === 'network') setOffline(true);
      if (info.closeDialog) {
        setDialog(null);
        setDialogReason('');
        setNotice(info.message);
      } else {
        setDialogError(info.message);
      }
      if (info.reload) {
        void loadOverview();
        if (detailId !== null) void loadDetail(detailId);
      }
    } finally {
      finish();
    }
  }

  async function executeRevoke(grant: GrantView) {
    if (!start(`revoke:${grant.id}`)) return;
    setDialogError(null);
    setBannerError(null);
    setNotice(null);
    try {
      const result = await postJson(
        `/api/admin/grants/${encodeURIComponent(grant.id)}/revoke`,
        {},
      );
      if (result.status === 401) {
        window.location.replace('/login');
        return;
      }
      if (result.ok) {
        setDialog(null);
        setNotice(`Đã thu hồi kết nối ${grant.clientName}.`);
        void loadOverview();
        if (detailId !== null) void loadDetail(detailId);
        return;
      }
      const info = actionError(result.networkError ? 0 : result.status, result.data);
      if (info.kind === 'unauthorized') {
        window.location.replace('/login');
        return;
      }
      if (info.kind === 'network') setOffline(true);
      if (info.closeDialog) {
        setDialog(null);
        setNotice(info.message);
      } else {
        setDialogError(info.message);
      }
      if (info.reload) void loadOverview();
    } finally {
      finish();
    }
  }

  async function logout() {
    if (!start('logout')) return;
    setBannerError(null);
    try {
      const result = await postJson('/api/admin/logout', {});
      if (result.ok || result.status === 401) {
        window.location.assign('/login');
        return;
      }
      setBannerError(
        result.networkError ? NETWORK_ERROR_MESSAGE : 'Không thể đăng xuất. Hãy thử lại.',
      );
    } finally {
      finish();
    }
  }

  function requestRelease(session: SessionView) {
    const serverTime = overview ? overview.serverTime : new Date().toISOString();
    const snapshot = snapshotAction(session);
    if (isLeaseActive(session, serverTime)) {
      setDialogError(null);
      setDialogReason('');
      setDialog({ kind: 'release', snapshot });
      return;
    }
    void executeSessionAction('release', snapshot);
  }

  function openResume(session: SessionView) {
    setDialogError(null);
    setDialogReason('');
    setDialog({ kind: 'resume', snapshot: snapshotAction(session) });
  }

  function openDrop(session: SessionView) {
    setDialogError(null);
    setDialogReason('');
    setDialog({ kind: 'drop', snapshot: snapshotAction(session) });
  }

  function openRevoke(grant: GrantView) {
    setDialogError(null);
    setDialog({ kind: 'revoke', grant });
  }

  if (!loadedOnce) {
    return (
      <main className="mx-auto max-w-6xl p-4 sm:p-6">
        <h1 className="text-2xl font-semibold">OpenDolphin</h1>
        <p className="mt-4 text-slate-600">Đang tải…</p>
      </main>
    );
  }

  const busy = inFlight !== null;
  const serverTime = overview ? overview.serverTime : new Date().toISOString();

  return (
    <main className="mx-auto w-full max-w-6xl p-4 sm:p-6">
      <header className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">OpenDolphin — Dashboard theo dõi tiến trình</h1>
          {overview && (
            <p className="text-xs text-slate-600" title={overview.serverTime}>
              Đồng bộ gần nhất: {clockLabel(overview.serverTime)}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-slate-700">Project</span>
            <select
              aria-label="Lọc theo project"
              value={project}
              onChange={(event) => setProject(event.target.value)}
              className="min-h-10 max-w-[14rem] rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm"
            >
              <option value="">Tất cả project</option>
              {(overview?.projects ?? []).map((item) => (
                <option key={item.id} value={item.slug}>
                  {item.name} ({item.slug})
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-h-10 items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={includeFinished}
              onChange={(event) => setIncludeFinished(event.target.checked)}
              className="h-4 w-4"
            />
            Hiện change đã kết thúc
          </label>
          <button
            type="button"
            onClick={() => void loadOverview()}
            className="min-h-10 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800"
          >
            Làm mới
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void logout()}
            className="min-h-10 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 disabled:opacity-60"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      {offline && (
        <div
          role="alert"
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
        >
          <span>Mất kết nối tới máy chủ. Dữ liệu bên dưới là lần tải gần nhất.</span>
          <button
            type="button"
            onClick={() => void loadOverview()}
            className="min-h-9 rounded-md border border-amber-400 bg-white px-3 py-1 font-semibold text-amber-900"
          >
            Thử lại
          </button>
        </div>
      )}
      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="fixed inset-x-4 top-4 z-[60] mx-auto flex max-w-xl flex-wrap items-center justify-between gap-2 rounded-md border border-blue-300 bg-blue-50 p-3 text-sm text-blue-900 shadow-lg"
        >
          <span className="min-w-0 break-words">{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="min-h-9 rounded-md border border-blue-300 bg-white px-3 py-1 font-medium"
          >
            Đóng
          </button>
        </div>
      )}
      {bannerError && (
        <div className="mt-4">
          <ErrorBanner>{bannerError}</ErrorBanner>
        </div>
      )}

      {!overview ? (
        <section className="mt-6 rounded-lg border border-slate-200 bg-white p-4">
          <p className="text-slate-700">
            {offline ? 'Chưa tải được dữ liệu từ máy chủ.' : 'Chưa có dữ liệu.'}
          </p>
          <button
            type="button"
            onClick={() => void loadOverview()}
            className="mt-3 min-h-10 rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white"
          >
            Thử lại
          </button>
        </section>
      ) : (
        <>
          {overview.truncated.projects && (
            <p className="mt-3 text-xs text-slate-600">Danh sách project đã bị cắt.</p>
          )}

          {overview.projects.length === 0 &&
            overview.agents.length === 0 &&
            overview.sessions.length === 0 &&
            overview.grants.length === 0 && (
              <section className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
                <h2 className="text-base font-semibold">Chưa có gì để theo dõi</h2>
                <p className="mt-2">
                  Hãy cấu hình MCP cho Antigravity: mở cửa sổ Worker trỏ tới{' '}
                  <code className="break-all rounded bg-white px-1">{window.location.origin}/worker/mcp</code>,
                  hoặc cửa sổ Reviewer trỏ tới{' '}
                  <code className="break-all rounded bg-white px-1">{window.location.origin}/reviewer/mcp</code>.
                  Sau khi kết nối, cửa sổ và change sẽ xuất hiện tại đây.
                </p>
              </section>
            )}

          <section className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <CountCard label="Change đang chạy" value={overview.counts.activeSessions} />
            <CountCard label="Agent đang làm việc" value={overview.counts.workingAgents} />
            <CountCard label="Cửa sổ đang trực chờ" value={overview.counts.waitingAgents} />
            <CountCard label="Chờ Owner quyết định" value={overview.counts.ownerPending} />
            <CountCard
              label="Cảnh báo cần chú ý"
              value={overview.counts.criticalAlerts + overview.counts.warningAlerts}
              detail={`${overview.counts.criticalAlerts} nghiêm trọng · ${overview.counts.warningAlerts} cảnh báo`}
            />
          </section>

          <section className="mt-6">
            <h2 className="text-lg font-semibold">Cần chú ý &amp; Vấn đề phát sinh</h2>
            {overview.truncated.alerts && (
              <p className="mt-1 text-xs text-slate-600">Đang hiển thị một phần danh sách cảnh báo.</p>
            )}
            {overview.alerts.length === 0 ? (
              <p className="mt-2 rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">
                Mọi tiến trình đang vận hành bình thường
              </p>
            ) : (
              <div className="mt-2 space-y-2">
                {overview.alerts.map((alert, index) => (
                  <AlertCard
                    key={`${alert.kind}-${alert.session.id}-${alert.since}-${index}`}
                    alert={alert}
                    stopRuleRounds={overview.stopRuleRounds}
                    serverTime={overview.serverTime}
                    onOpenSession={openDetail}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="mt-6">
            <h2 className="text-lg font-semibold">Tiến trình Agent đang kết nối</h2>
            {overview.truncated.agents && (
              <p className="mt-1 text-xs text-slate-600">Đang hiển thị một phần danh sách tiến trình Agent.</p>
            )}
            {overview.agents.length === 0 ? (
              <p className="mt-2 rounded-md border border-slate-200 bg-white p-3 text-sm text-slate-600">
                Chưa có cửa sổ Agent nào đang kết nối. Hãy cấu hình MCP cho Antigravity tại{' '}
                <code className="break-all">{window.location.origin}/worker/mcp</code> hoặc{' '}
                <code className="break-all">{window.location.origin}/reviewer/mcp</code>.
              </p>
            ) : (
              <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2">
                {overview.agents.map((agent) => (
                  <AgentCard
                    key={agent.id}
                    agent={agent}
                    serverTime={overview.serverTime}
                    onRelease={requestRelease}
                    onOpenSession={openDetail}
                    busy={busy}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="mt-6">
            <h2 className="text-lg font-semibold">Change &amp; Giai đoạn quy trình</h2>
            {overview.truncated.sessions && (
              <p className="mt-1 text-xs text-slate-600">Đang hiển thị một phần danh sách change.</p>
            )}
            {overview.sessions.length === 0 ? (
              <p className="mt-2 rounded-md border border-slate-200 bg-white p-3 text-sm text-slate-600">
                {project.length > 0 || includeFinished
                  ? 'Không có change nào khớp bộ lọc.'
                  : 'Chưa có change nào. Hãy cấu hình MCP cho Antigravity để bắt đầu.'}
              </p>
            ) : (
              <div className="mt-2 space-y-3">
                {overview.sessions.map((session) => (
                  <SessionCard
                    key={session.id}
                    session={session}
                    serverTime={overview.serverTime}
                    onOpen={() => openDetail(session.id)}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="mt-6 pb-8">
            <h2 className="text-lg font-semibold">Kết nối đã cấp (Grants)</h2>
            {overview.truncated.grants && (
              <p className="mt-1 text-xs text-slate-600">Đang hiển thị một phần danh sách kết nối.</p>
            )}
            {overview.grants.length === 0 ? (
              <p className="mt-2 rounded-md border border-slate-200 bg-white p-3 text-sm text-slate-600">
                Chưa có kết nối nào được cấp.
              </p>
            ) : (
              <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2">
                {overview.grants.map((grant) => (
                  <GrantCard
                    key={grant.id}
                    grant={grant}
                    serverTime={overview.serverTime}
                    onRevoke={openRevoke}
                    busy={busy}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {detailId !== null && (
        <DetailDrawer
          detailId={detailId}
          detail={detail}
          loading={detailLoading}
          error={detailError}
          busy={busy}
          onClose={closeDetail}
          onRetry={() => void loadDetail(detailId)}
          onRelease={requestRelease}
          onResume={openResume}
          onDrop={openDrop}
        />
      )}

      {dialog && (
        <DialogShell
          title={
            dialog.kind === 'release'
              ? `Gỡ lease — ${dialog.snapshot.changeName}`
              : dialog.kind === 'resume'
                ? `Cho chạy tiếp — ${dialog.snapshot.changeName}`
                : dialog.kind === 'drop'
                  ? `Hủy change — ${dialog.snapshot.changeName}`
                  : `Thu hồi kết nối — ${dialog.grant.clientName}`
          }
          onClose={() => {
            if (busy) return;
            setDialog(null);
            setDialogError(null);
          }}
        >
          {dialog.kind === 'release' && (
            <ReleaseDialogBody
              snapshot={dialog.snapshot}
              serverTime={serverTime}
              error={dialogError}
              busy={busy}
              onCancel={() => setDialog(null)}
              onConfirm={() => void executeSessionAction('release', dialog.snapshot)}
            />
          )}
          {dialog.kind === 'resume' && (
            <ReasonDialogBody
              description={`Change sẽ quay lại trạng thái: ${
                dialog.snapshot.session.resumeState
                  ? stateLabel(dialog.snapshot.session.resumeState)
                  : 'không rõ'
              }.`}
              reason={dialogReason}
              onReason={setDialogReason}
              error={dialogError}
              busy={busy}
              confirmLabel="Cho chạy tiếp"
              onCancel={() => setDialog(null)}
              onConfirm={() =>
                void executeSessionAction('resume', dialog.snapshot, dialogReason)
              }
            />
          )}
          {dialog.kind === 'drop' && (
            <ReasonDialogBody
              description={`Hủy change chỉ dừng điều phối trên OpenDolphin, không xóa nhánh Git (${dialog.snapshot.session.branch}). Không hoàn tác được: không có đường ra khỏi DROPPED và đồng bộ lại từ Git cũng không mở lại change.`}
              reason={dialogReason}
              onReason={setDialogReason}
              error={dialogError}
              busy={busy}
              confirmLabel="Hủy change"
              danger
              onCancel={() => setDialog(null)}
              onConfirm={() => void executeSessionAction('drop', dialog.snapshot, dialogReason)}
            />
          )}
          {dialog.kind === 'revoke' && (
            <div>
              <p className="text-sm text-slate-700 break-words">
                Thu hồi kết nối của <strong>{dialog.grant.clientName}</strong> ({dialog.grant.username},{' '}
                {agentRoleLabel(dialog.grant.role)}). Các cửa sổ trực thuộc ({dialog.grant.agentCount}) sẽ mất
                kết nối, vé chờ bị xóa và lease còn giữ sẽ được nhả.
              </p>
              {dialogError && (
                <div className="mt-3">
                  <ErrorBanner>{dialogError}</ErrorBanner>
                </div>
              )}
              <div className="mt-4 flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setDialog(null)}
                  className="min-h-10 rounded-md border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 disabled:opacity-60"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void executeRevoke(dialog.grant)}
                  className="min-h-10 rounded-md bg-red-600 px-3 py-2 text-sm font-semibold text-white disabled:opacity-60"
                >
                  Xác nhận thu hồi
                </button>
              </div>
            </div>
          )}
        </DialogShell>
      )}
    </main>
  );
}

function CountCard({
  label,
  value,
  detail,
}: {
  label: string;
  value: number;
  detail?: string;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
      <p className="text-xs text-slate-600 break-words">{label}</p>
      <p className="mt-1 text-2xl font-bold text-slate-900">{value}</p>
      {detail && <p className="mt-1 text-xs text-slate-500 break-words">{detail}</p>}
    </div>
  );
}

function SessionCard({
  session,
  serverTime,
  onOpen,
}: {
  session: SessionView;
  serverTime: string;
  onOpen: () => void;
}) {
  const info = stageFor(session.state);
  const alerts =
    session.state === 'BLOCKED'
      ? 'Change đang bị chặn.'
      : null;
  return (
    <article className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-semibold break-words">
            {session.changeName}{' '}
            <span className="text-xs font-normal text-slate-500">
              {session.project.slug} · {roundLabel(session.state, session.round)}
            </span>
          </h3>
          <p className="mt-1 text-sm text-slate-800 break-words">{info.statusLabel}</p>
          <p className="text-xs text-slate-600 break-words">
            Tới lượt: {info.turnLabel} · {info.kitStep}
          </p>
        </div>
        <button
          type="button"
          onClick={onOpen}
          className="min-h-9 shrink-0 rounded-md border border-slate-300 bg-white px-3 py-1 text-sm font-medium text-slate-800"
        >
          Chi tiết
        </button>
      </div>
      <div className="mt-3">
        <StageBar state={session.state} />
      </div>
      <div className="mt-2 grid grid-cols-1 gap-1 text-xs text-slate-600 sm:grid-cols-2">
        <p className="break-words">
          Đang giữ: {session.holder ? `${session.holder.hostname} (${agentRoleLabel(session.holder.role)})` : 'không ai'}
        </p>
        <p>
          Ở bước hiện tại: {elapsedLabel(session.readyAt, serverTime)}
          {session.leaseExpiresAt && ` · Lease ${remainingLabel(session.leaseExpiresAt, serverTime)}`}
        </p>
      </div>
      {session.progressNote && (
        <p className="mt-1 text-xs text-slate-700 break-words">
          Bước con mới nhất:{' '}
          <UntrustedText value={session.progressNote} className="inline" />
          {session.progressUpdatedAt && ` (${elapsedLabel(session.progressUpdatedAt, serverTime)})`}
        </p>
      )}
      {session.blockReason && (
        <p className="mt-1 text-xs text-red-800 break-words">
          Lý do chặn: <UntrustedText value={session.blockReason} className="inline" />
        </p>
      )}
      {alerts && <p className="mt-1 text-xs text-slate-600">{alerts}</p>}
    </article>
  );
}

function DetailDrawer({
  detailId,
  detail,
  loading,
  error,
  busy,
  onClose,
  onRetry,
  onRelease,
  onResume,
  onDrop,
}: {
  detailId: string;
  detail: SessionDetail | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onRetry: () => void;
  onRelease: (session: SessionView) => void;
  onResume: (session: SessionView) => void;
  onDrop: (session: SessionView) => void;
}) {
  const guidance = detail ? ownerGuidance(detail.session.state) : null;
  const canResume =
    detail !== null &&
    detail.session.state === 'BLOCKED' &&
    detail.session.resumeState !== null &&
    detail.session.resumeState !== 'BLOCKED' &&
    detail.session.resumeState !== 'DONE' &&
    detail.session.resumeState !== 'DROPPED';
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30">
      <aside
        aria-label={`Chi tiết change ${detail ? detail.session.changeName : detailId}`}
        className="h-full w-full max-w-xl overflow-y-auto bg-white p-4 shadow-xl sm:p-5"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-semibold break-words">
            {detail ? `${detail.session.project.slug} / ${detail.session.changeName}` : 'Chi tiết change'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="min-h-9 shrink-0 rounded-md border border-slate-300 px-3 py-1 text-sm text-slate-700"
          >
            Đóng
          </button>
        </div>

        {loading && <p className="mt-4 text-slate-600">Đang tải…</p>}
        {error && (
          <div className="mt-4">
            <ErrorBanner>{error}</ErrorBanner>
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 min-h-9 rounded-md border border-slate-300 px-3 py-1 text-sm font-medium"
            >
              Thử lại
            </button>
          </div>
        )}

        {!loading && !error && detail && (
          <div className="mt-4 space-y-4">
            <div>
              <p className="text-sm font-medium text-slate-800 break-words">
                {stateLabel(detail.session.state)}
              </p>
              <p className="text-xs text-slate-600">
                {roundLabel(detail.session.state, detail.session.round)} · {stageFor(detail.session.state).kitStep} ·
                Tới lượt: {stageFor(detail.session.state).turnLabel}
              </p>
              <div className="mt-2">
                <StageBar state={detail.session.state} />
              </div>
            </div>

            {detail.alerts.length > 0 && (
              <div className="space-y-2">
                {detail.alerts.map((alert, index) => {
                  const content = alertContent(alert, detail.stopRuleRounds);
                  return (
                    <div
                      key={`${alert.kind}-${index}`}
                      className={`rounded-md border p-2 text-sm ${
                        alert.severity === 'critical'
                          ? 'border-red-300 bg-red-50'
                          : 'border-amber-300 bg-amber-50'
                      }`}
                    >
                      <p className="font-semibold break-words">{content.title}</p>
                      <p className="break-words">{content.message}</p>
                      {content.action && <p className="break-words">{content.action}</p>}
                    </div>
                  );
                })}
              </div>
            )}

            <section>
              <h3 className="text-sm font-semibold">Thông tin Git</h3>
              <dl className="mt-1 grid grid-cols-1 gap-1 text-xs text-slate-700">
                <div className="break-all">
                  <dt className="inline font-medium">Nhánh: </dt>
                  <dd className="inline">{detail.session.branch}</dd>
                </div>
                <div className="break-all">
                  <dt className="inline font-medium">Commit mong đợi: </dt>
                  <dd className="inline">{detail.session.expectedSha}</dd>
                </div>
                <div className="break-all">
                  <dt className="inline font-medium">File báo cáo: </dt>
                  <dd className="inline">{detail.session.reportFile ?? '—'}</dd>
                </div>
                <div>
                  <dt className="inline font-medium">Người giữ: </dt>
                  <dd className="inline">
                    {detail.session.holder
                      ? `${detail.session.holder.hostname} — ${detail.session.holder.workspace} (${agentRoleLabel(detail.session.holder.role)})`
                      : 'không ai'}
                  </dd>
                </div>
                {detail.session.holder && (
                  <div>
                    <dt className="inline font-medium">Lần cuối thấy người giữ: </dt>
                    <dd className="inline">
                      {elapsedLabel(detail.session.holder.lastSeenAt, detail.serverTime)}
                    </dd>
                  </div>
                )}
                {detail.session.leaseExpiresAt && (
                  <div>
                    <dt className="inline font-medium">Lease: </dt>
                    <dd className="inline">
                      {remainingLabel(detail.session.leaseExpiresAt, detail.serverTime)}
                    </dd>
                  </div>
                )}
              </dl>
            </section>

            <section>
              <h3 className="text-sm font-semibold">Tóm tắt bàn giao</h3>
              <p className="mt-1 text-sm text-slate-700">
                <UntrustedText value={detail.session.summary} />
              </p>
              {detail.session.progressNote && (
                <p className="mt-1 text-xs text-slate-700">
                  Bước con mới nhất:{' '}
                  <UntrustedText value={detail.session.progressNote} className="inline" />
                </p>
              )}
              {detail.session.blockReason && (
                <p className="mt-1 text-xs text-red-800">
                  Lý do chặn: <UntrustedText value={detail.session.blockReason} className="inline" />
                  {detail.session.resumeState &&
                    ` · Quay lại: ${stateLabel(detail.session.resumeState)}`}
                </p>
              )}
            </section>

            {guidance && (
              <section className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
                <h3 className="font-semibold">Hướng dẫn bước của Owner</h3>
                <p className="mt-1 break-words">{guidance}</p>
              </section>
            )}

            <section>
              <h3 className="text-sm font-semibold">Thao tác</h3>
              <div className="mt-2 flex flex-wrap gap-2">
                {isHoldingState(detail.session.state) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRelease(detail.session)}
                    className="min-h-10 rounded-md bg-amber-600 px-3 py-2 text-sm font-semibold text-white disabled:opacity-60"
                  >
                    Gỡ lease
                  </button>
                )}
                {canResume && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onResume(detail.session)}
                    className="min-h-10 rounded-md bg-slate-900 px-3 py-2 text-sm font-semibold text-white disabled:opacity-60"
                  >
                    Cho chạy tiếp
                  </button>
                )}
                {!isFinishedState(detail.session.state) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onDrop(detail.session)}
                    className="min-h-10 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm font-semibold text-red-800 disabled:opacity-60"
                  >
                    Hủy change
                  </button>
                )}
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold">Dòng thời gian sự kiện</h3>
              {detail.events.length === 0 ? (
                <p className="mt-1 text-sm text-slate-600">Chưa có sự kiện nào.</p>
              ) : (
                <ol className="mt-2 space-y-2">
                  {detail.events.map((event) => (
                    <li key={event.id} className="min-w-0 rounded-md border border-slate-200 p-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold break-words">{event.event}</span>
                        <span className="text-slate-600">
                          {event.fromState ? `${stateLabel(event.fromState)} → ` : ''}
                          {stateLabel(event.toState)}
                        </span>
                        <span className="text-slate-500">Round {event.round}</span>
                        <span className="text-slate-500">
                          {elapsedLabel(event.createdAt, detail.serverTime)}
                        </span>
                      </div>
                      {event.summary && (
                        <p className="mt-1 text-slate-700 break-words">
                          <UntrustedText value={event.summary} className="inline" />
                        </p>
                      )}
                      {event.commitSha && (
                        <p className="mt-1 text-slate-600 break-all">Commit: {event.commitSha}</p>
                      )}
                      {event.reportFile && (
                        <p className="mt-1 text-slate-600 break-all">Báo cáo: {event.reportFile}</p>
                      )}
                      <p className="mt-1 text-slate-500 break-all">
                        Người ghi: {event.agentId === null ? 'Admin / CLI / hệ thống' : `Agent ${event.agentId}`}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        )}
      </aside>
    </div>
  );
}

function ReleaseDialogBody({
  snapshot,
  serverTime,
  error,
  busy,
  onCancel,
  onConfirm,
}: {
  snapshot: ActionSnapshot;
  serverTime: string;
  error: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const holder = snapshot.session.holder;
  return (
    <div>
      <p className="text-sm text-slate-700 break-words">
        Lease của change này còn hiệu lực
        {snapshot.session.leaseExpiresAt &&
          ` (${remainingLabel(snapshot.session.leaseExpiresAt, serverTime)})`}
        .
      </p>
      {holder ? (
        <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="break-words">
            Cửa sổ đang giữ: <strong>{holder.hostname}</strong>
          </p>
          <p className="break-all">Checkout: {holder.workspace}</p>
          <p>Lần cuối thấy: {elapsedLabel(holder.lastSeenAt, serverTime)}</p>
          <p className="mt-2">
            Cửa sổ này sẽ nhận LEASE_LOST và phải dừng lại.
          </p>
        </div>
      ) : (
        <p className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          Không xác định được cửa sổ đang giữ; lease vẫn còn hạn và sẽ bị gỡ.
        </p>
      )}
      {error && (
        <div className="mt-3">
          <ErrorBanner>{error}</ErrorBanner>
        </div>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="min-h-10 rounded-md border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 disabled:opacity-60"
        >
          Hủy
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="min-h-10 rounded-md bg-amber-600 px-3 py-2 text-sm font-semibold text-white disabled:opacity-60"
        >
          Xác nhận gỡ lease
        </button>
      </div>
    </div>
  );
}

function ReasonDialogBody({
  description,
  reason,
  onReason,
  error,
  busy,
  confirmLabel,
  danger = false,
  onCancel,
  onConfirm,
}: {
  description: string;
  reason: string;
  onReason: (value: string) => void;
  error: string | null;
  busy: boolean;
  confirmLabel: string;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const check = validateReason(reason, true);
  return (
    <div>
      <p className="text-sm text-slate-700 break-words">{description}</p>
      <label className="mt-3 block">
        <span className="text-sm font-medium text-slate-700">Lý do (bắt buộc)</span>
        <textarea
          name="reason"
          maxLength={500}
          rows={3}
          value={reason}
          onChange={(event) => onReason(event.target.value)}
          className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
          required
        />
      </label>
      {reason.length > 0 && !check.ok && check.error && (
        <p className="mt-1 text-xs text-red-700">{check.error}</p>
      )}
      {error && (
        <div className="mt-3">
          <ErrorBanner>{error}</ErrorBanner>
        </div>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="min-h-10 rounded-md border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 disabled:opacity-60"
        >
          Hủy
        </button>
        <button
          type="button"
          disabled={busy || !check.ok}
          onClick={onConfirm}
          className={`min-h-10 rounded-md px-3 py-2 text-sm font-semibold text-white disabled:opacity-60 ${
            danger ? 'bg-red-600' : 'bg-slate-900'
          }`}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}
