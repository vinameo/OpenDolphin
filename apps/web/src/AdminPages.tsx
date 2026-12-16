import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  activityLabel,
  adminLoginErrorMessage,
  agentRoleLabel,
  actionError,
  alertActionKind,
  alertContent,
  availableSessionActions,
  beginWrite,
  buildActionBody,
  clockLabel,
  countTiles,
  elapsedLabel,
  endWrite,
  errorDestination,
  escapeTarget,
  eventActorName,
  eventLabel,
  groupAgents,
  groupGrants,
  headerBadge,
  IDLE_WRITE,
  initialRefreshPlan,
  isEmptySystem,
  markRefreshed,
  nextRefreshAt,
  noticeAutoDismissMs,
  oneLine,
  overviewPath,
  ownerGuidance,
  remainingLabel,
  releaseNeedsConfirm,
  roundLabel,
  rowNote,
  sessionActorText,
  setVisibility,
  shortSha,
  showRoundBadge,
  shouldRefresh,
  snapshotAction,
  stageBar,
  stageFor,
  stateLabel,
  tabCounts,
  turnText,
  validateReason,
  visibleEvents,
  workspaceBase,
  EVENT_PAGE_SIZE,
  NETWORK_ERROR_MESSAGE,
  type ActionSnapshot,
  type AdminLoginError,
  type AgentView,
  type AlertView,
  type ChangeState,
  type DashboardTab,
  type GrantView,
  type HeaderBadge,
  type NoticeState,
  type Overview,
  type RefreshPlan,
  type SessionAction,
  type SessionDetail,
  type SessionView,
  type StageTone,
  type Untrusted,
  type Visibility,
  type WriteState,
} from './dashboard-model';
import { roleView } from './view-model';

const FOCUS_CLASS =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600';
const MOTION_CLASS = 'motion-safe:transition-colors motion-reduce:transition-none';
const BUTTON_CLASS = `min-h-9 cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 ${FOCUS_CLASS} ${MOTION_CLASS}`;
const PRIMARY_BUTTON_CLASS = `min-h-9 cursor-pointer rounded-md bg-slate-900 px-3 py-1 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60 ${FOCUS_CLASS} ${MOTION_CLASS}`;
const DANGER_BUTTON_CLASS = `min-h-9 cursor-pointer rounded-md bg-red-600 px-3 py-1 text-sm font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60 ${FOCUS_CLASS} ${MOTION_CLASS}`;
const AMBER_BUTTON_CLASS = `min-h-9 cursor-pointer rounded-md bg-amber-600 px-3 py-1 text-sm font-semibold text-white hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-60 ${FOCUS_CLASS} ${MOTION_CLASS}`;
const LINK_BUTTON_CLASS = `cursor-pointer text-left font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-900 break-words ${FOCUS_CLASS} ${MOTION_CLASS}`;

const BADGE_CLASS: Record<HeaderBadge['tone'], string> = {
  gray: 'border-slate-300 bg-slate-100 text-slate-700',
  red: 'border-red-300 bg-red-50 text-red-800',
  yellow: 'border-amber-300 bg-amber-50 text-amber-900',
  green: 'border-emerald-300 bg-emerald-50 text-emerald-800',
};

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
  if (value === null) return null;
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
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-4 text-slate-900">
      <section className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold">OpenDolphin</h1>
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
                        className={`font-semibold underline break-all cursor-pointer ${FOCUS_CLASS}`}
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
                  className={`mt-1 w-full rounded-md border border-slate-300 px-3 py-2.5 ${FOCUS_CLASS}`}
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
                  className={`mt-1 w-full rounded-md border border-slate-300 px-3 py-2.5 ${FOCUS_CLASS}`}
                  required
                />
              </label>
              <button
                type="submit"
                disabled={inFlight !== null}
                className={`min-h-11 w-full rounded-md bg-slate-900 px-4 py-2.5 font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer ${FOCUS_CLASS} ${MOTION_CLASS}`}
              >
                Đăng nhập
              </button>
            </form>
          </>
        )}
      </section>
    </main>
  );
}

const STAGE_BAR_TONE: Record<StageTone, string> = {
  pending: 'bg-slate-200',
  passed: 'bg-blue-400',
  current: 'bg-blue-600',
  fix: 'bg-amber-500',
  blocked: 'bg-red-600',
  dropped: 'bg-slate-600',
};

const STAGE_TEXT_TONE: Record<StageTone, string> = {
  pending: 'bg-slate-100 text-slate-500',
  passed: 'bg-blue-500 text-white',
  current: 'bg-blue-600 text-white',
  fix: 'bg-amber-500 text-white',
  blocked: 'bg-red-600 text-white',
  dropped: 'bg-slate-600 text-white',
};

function StageBar({
  state,
  resumeState = null,
  compact = false,
}: {
  state: ChangeState;
  resumeState?: ChangeState | null;
  compact?: boolean;
}) {
  const view = stageBar(state, resumeState);
  if (compact) {
    return (
      <div role="group" aria-label={view.ariaLabel} className="grid grid-cols-5 gap-1">
        {view.segments.map((segment) => (
          <span
            key={segment.stage}
            role="img"
            aria-label={segment.ariaLabel}
            className={`h-1.5 rounded-sm ${STAGE_BAR_TONE[segment.tone]}`}
          />
        ))}
      </div>
    );
  }
  return (
    <div role="group" aria-label={view.ariaLabel} className="grid grid-cols-5 gap-1">
      {view.segments.map((segment) => (
        <span
          key={segment.stage}
          role="img"
          aria-label={segment.ariaLabel}
          className={`min-w-0 rounded px-1 py-1 text-center text-[10px] leading-tight break-words sm:text-xs ${STAGE_TEXT_TONE[segment.tone]}`}
        >
          {segment.fullName}
        </span>
      ))}
    </div>
  );
}

function stateBadgeClass(state: ChangeState): string {
  if (state === 'BLOCKED') return 'bg-red-100 text-red-800 border-red-300';
  if (state === 'DONE') return 'bg-emerald-100 text-emerald-800 border-emerald-300';
  if (state === 'DROPPED') return 'bg-slate-200 text-slate-700 border-slate-300';
  if (state === 'CHANGES_REQUESTED' || state === 'OWNER_FEEDBACK' || state === 'FIXING') {
    return 'bg-amber-100 text-amber-900 border-amber-300';
  }
  return 'bg-blue-100 text-blue-800 border-blue-300';
}

function CountStrip({ counts }: { counts: Overview['counts'] }) {
  const tiles = countTiles(counts);
  return (
    <section className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
      {tiles.map((tile) => {
        const isAlerts = tile.key === 'alerts';
        let accent = 'border-slate-200 bg-white text-slate-900';
        if (isAlerts && tile.value > 0) {
          accent =
            counts.criticalAlerts > 0
              ? 'border-red-300 bg-red-50 text-red-800'
              : 'border-amber-300 bg-amber-50 text-amber-900';
        }
        return (
          <div key={tile.key} className={`min-w-0 rounded-md border px-3 py-2 ${accent}`}>
            <p className="text-xs break-words opacity-80">{tile.label}</p>
            <p className="text-lg font-semibold leading-tight">{tile.value}</p>
            {tile.detail && <p className="text-[11px] break-words">{tile.detail}</p>}
          </div>
        );
      })}
    </section>
  );
}

function AlertRow({
  alert,
  stopRuleRounds,
  serverTime,
  onOpenSession,
  onRelease,
  busy,
}: {
  alert: AlertView;
  stopRuleRounds: number;
  serverTime: string;
  onOpenSession: (sessionId: string, opener?: HTMLElement | null) => void;
  onRelease: (session: SessionView, opener?: HTMLElement | null, alertKind?: AlertView['kind']) => void;
  busy: boolean;
}) {
  const content = alertContent(alert, stopRuleRounds);
  const critical = alert.severity === 'critical';
  const action = alertActionKind(alert.kind);
  return (
    <article
      className={`flex flex-col gap-1 border-l-4 bg-white px-3 py-2 text-sm sm:flex-row sm:flex-nowrap sm:items-center sm:gap-2 ${
        critical ? 'border-l-red-600' : 'border-l-amber-500'
      }`}
    >
      <span
        className={`shrink-0 rounded px-1.5 py-0.5 text-xs font-semibold ${
          critical ? 'bg-red-600 text-white' : 'bg-amber-500 text-white'
        }`}
      >
        {critical ? 'Nghiêm trọng' : 'Cảnh báo'}
      </span>
      <button
        type="button"
        onClick={(event) => onOpenSession(alert.session.id, event.currentTarget)}
        className={`shrink-0 ${LINK_BUTTON_CLASS}`}
      >
        {alert.session.project.slug} / {alert.session.changeName}
      </button>
      <span
        className="min-w-0 text-slate-800 break-words sm:flex-1 sm:truncate"
        title={content.message}
      >
        {content.message}
      </span>
      <span className="shrink-0 text-xs text-slate-500">
        {elapsedLabel(alert.since, serverTime)}
      </span>
      {action === 'release' ? (
        <button
          type="button"
          disabled={busy}
          onClick={(event) => onRelease(alert.session, event.currentTarget, alert.kind)}
          className={`shrink-0 ${AMBER_BUTTON_CLASS}`}
        >
          Gỡ lease
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={(event) => onOpenSession(alert.session.id, event.currentTarget)}
          className={`shrink-0 ${BUTTON_CLASS}`}
        >
          Chi tiết
        </button>
      )}
    </article>
  );
}

function AgentRow({
  agent,
  serverTime,
  onRelease,
  onOpenSession,
  busy,
}: {
  agent: AgentView;
  serverTime: string;
  onRelease: (session: SessionView, opener?: HTMLElement | null) => void;
  onOpenSession: (sessionId: string, opener?: HTMLElement | null) => void;
  busy: boolean;
}) {
  const role = roleView(agent.role);
  const holding =
    (agent.activity === 'WORKING' || agent.activity === 'STALE') && agent.session !== null
      ? agent.session
      : null;
  const activityTone =
    agent.activity === 'WORKING'
      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
      : agent.activity === 'STALE'
        ? 'bg-amber-100 text-amber-800 border-amber-300'
        : agent.activity === 'WAITING'
          ? 'bg-blue-100 text-blue-800 border-blue-300'
          : 'bg-slate-100 text-slate-700 border-slate-300';
  const subline = holding
    ? [
        stateLabel(holding.state),
        showRoundBadge(holding.state, holding.round)
          ? roundLabel(holding.state, holding.round)
          : null,
        holding.leaseExpiresAt ? remainingLabel(holding.leaseExpiresAt, serverTime) : null,
        holding.progressNote ? oneLine(holding.progressNote.text) : null,
      ]
        .filter((part): part is string => part !== null && part.length > 0)
        .join(' · ')
    : '';
  return (
    <div className="px-3 py-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${activityTone}`}>
          {activityLabel(agent.activity)}
        </span>
        <RoleBadge role={agent.role} roleLabelText={role.label} />
        <span className="font-medium break-all">{agent.hostname}</span>
        <span
          className="min-w-0 max-w-[14rem] truncate font-mono text-xs text-slate-500"
          title={agent.workspace}
        >
          {workspaceBase(agent.workspace)}
        </span>
        {agent.project && (
          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700">
            {agent.project.slug}
          </span>
        )}
        <span className="text-xs text-slate-500">
          {agent.activity === 'STALE'
            ? `im lặng từ ${elapsedLabel(agent.lastSeenAt, serverTime)}`
            : elapsedLabel(agent.lastSeenAt, serverTime)}
        </span>
        {holding && (
          <button
            type="button"
            onClick={(event) => onOpenSession(holding.id, event.currentTarget)}
            className={LINK_BUTTON_CLASS}
          >
            {holding.changeName}
          </button>
        )}
        {agent.activity === 'WAITING' && (
          <span className="text-xs text-slate-600">
            {agent.waitChangeName === null ? 'Pool' : `Pinned · ${agent.waitChangeName}`}
          </span>
        )}
        {agent.activity === 'STALE' && holding && (
          <button
            type="button"
            disabled={busy}
            onClick={(event) => onRelease(holding, event.currentTarget)}
            className={AMBER_BUTTON_CLASS}
          >
            Gỡ lease
          </button>
        )}
      </div>
      {holding && (
        <p className="mt-1 truncate text-xs text-slate-600" title={subline}>
          {subline}
        </p>
      )}
    </div>
  );
}

function GrantRow({
  grant,
  serverTime,
  onRevoke,
  busy,
}: {
  grant: GrantView;
  serverTime: string;
  onRevoke: (grant: GrantView, opener?: HTMLElement | null) => void;
  busy: boolean;
}) {
  const revoked = grant.revokedAt !== null;
  const info = `${grant.username} · ${grant.agentCount} cửa sổ · ${elapsedLabel(grant.lastSeenAt, serverTime)}`;
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm sm:flex-nowrap">
      <span className="font-medium break-words">{grant.clientName}</span>
      <RoleBadge role={grant.role} roleLabelText={agentRoleLabel(grant.role)} />
      <span className="min-w-0 flex-1 truncate text-xs text-slate-600" title={info}>
        {info}
      </span>
      {revoked && (
        <span className="shrink-0 rounded bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-700">
          Đã thu hồi
        </span>
      )}
      {revoked && grant.revokedAt && (
        <span className="shrink-0 text-xs text-slate-500">
          {elapsedLabel(grant.revokedAt, serverTime)}
        </span>
      )}
      {!revoked && (
        <button
          type="button"
          disabled={busy}
          onClick={(event) => onRevoke(grant, event.currentTarget)}
          className={`shrink-0 border-red-300 bg-red-50 text-red-800 hover:bg-red-100 ${BUTTON_CLASS}`}
        >
          Thu hồi
        </button>
      )}
    </div>
  );
}

function ChangeRow({
  session,
  serverTime,
  onOpen,
}: {
  session: SessionView;
  serverTime: string;
  onOpen: (sessionId: string, opener?: HTMLElement | null) => void;
}) {
  const note = rowNote(session);
  const noteText = note ? oneLine(note.text) : null;
  const actor = sessionActorText(session);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={(event) => onOpen(session.id, event.currentTarget)}
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen(session.id, event.currentTarget);
        }
      }}
      className={`flex cursor-pointer items-start justify-between gap-3 px-3 py-2.5 hover:bg-slate-50 ${FOCUS_CLASS} ${MOTION_CLASS}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium break-words">{session.changeName}</span>
          <span className="text-xs text-slate-500">{session.project.slug}</span>
          <span
            className={`rounded border px-1.5 py-0.5 text-xs font-semibold ${stateBadgeClass(
              session.state,
            )}`}
          >
            {stateLabel(session.state)}
          </span>
          {showRoundBadge(session.state, session.round) && (
            <span className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-xs font-semibold text-amber-800">
              {roundLabel(session.state, session.round)}
            </span>
          )}
        </div>
        <div className="mt-2">
          <StageBar state={session.state} resumeState={session.resumeState} compact />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-600">
          {actor && <span className="break-words">{actor}</span>}
          <span>
            {elapsedLabel(session.readyAt, serverTime)}
            {session.leaseExpiresAt && ` · ${remainingLabel(session.leaseExpiresAt, serverTime)}`}
          </span>
        </div>
        {noteText && (
          <p
            className={`mt-1 truncate text-xs ${session.blockReason ? 'text-red-700' : 'text-slate-700'}`}
            title={noteText}
          >
            {noteText}
          </p>
        )}
      </div>
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        fill="none"
        className="mt-0.5 h-4 w-4 shrink-0 text-slate-400"
      >
        <path
          d="M7.5 5l5 5-5 5"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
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
  busy,
  children,
}: {
  title: string;
  onClose: () => void;
  busy: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4"
      onMouseDown={(event) => {
        downOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && downOnBackdrop.current) onClose();
        downOnBackdrop.current = false;
      }}
    >
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-t-lg bg-white p-4 shadow-xl outline-none sm:rounded-lg"
      >
        <div className="flex items-start justify-between gap-3">
          <h3 className="text-lg font-semibold break-words">{title}</h3>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={`shrink-0 ${BUTTON_CLASS}`}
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
  const [tab, setTab] = useState<DashboardTab>('change');
  const [showIdle, setShowIdle] = useState(false);
  const [showRevoked, setShowRevoked] = useState(false);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [dialogReason, setDialogReason] = useState('');
  const { inFlight, start, finish } = useWriteGuard();
  const requestSeq = useRef(0);
  const drawerOpenerRef = useRef<HTMLElement | null>(null);
  const dialogOpenerRef = useRef<HTMLElement | null>(null);
  const planRef = useRef<RefreshPlan>(
    initialRefreshPlan(document.visibilityState === 'visible' ? 'visible' : 'hidden'),
  );
  const busy = inFlight !== null;
  const serverTime = overview ? overview.serverTime : new Date().toISOString();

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

  function restoreFocus(ref: { current: HTMLElement | null }) {
    const element = ref.current;
    ref.current = null;
    if (element && element.isConnected) element.focus();
  }

  function openDetail(sessionId: string, opener?: HTMLElement | null) {
    drawerOpenerRef.current =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setShowAllEvents(false);
    setDetailId(sessionId);
    setDetail(null);
    setDetailError(null);
    void loadDetail(sessionId);
  }

  function dismissDetail() {
    setDetailId(null);
    setDetail(null);
    setDetailError(null);
    setShowAllEvents(false);
    restoreFocus(drawerOpenerRef);
  }

  function closeDetail() {
    if (busy) return;
    dismissDetail();
  }

  function openDialog(next: DialogState, opener?: HTMLElement | null) {
    dialogOpenerRef.current =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setDialogError(null);
    setDialogReason('');
    setNotice(null);
    setDialog(next);
  }

  function dismissDialog() {
    setDialog(null);
    setDialogError(null);
    setDialogReason('');
    restoreFocus(dialogOpenerRef);
  }

  function closeDialog() {
    if (busy) return;
    dismissDialog();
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
        dismissDialog();
        setNotice({ kind: 'success', text: done });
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
      const destination = errorDestination(info, dialog !== null);
      if (info.closeDialog) dismissDialog();
      if (destination === 'notice') setNotice({ kind: 'error', text: info.message });
      else setDialogError(info.message);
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
        dismissDialog();
        setNotice({ kind: 'success', text: `Đã thu hồi kết nối ${grant.clientName}.` });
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
      const destination = errorDestination(info, dialog !== null);
      if (info.closeDialog) dismissDialog();
      if (destination === 'notice') setNotice({ kind: 'error', text: info.message });
      else setDialogError(info.message);
      if (info.reload) void loadOverview();
    } finally {
      finish();
    }
  }

  async function logout() {
    if (!start('logout')) return;
    setBannerError(null);
    setNotice(null);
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

  function requestRelease(
    session: SessionView,
    opener?: HTMLElement | null,
    alertKind?: AlertView['kind'],
  ) {
    const snapshot = snapshotAction(session);
    if (releaseNeedsConfirm(session, serverTime, alertKind ?? null)) {
      openDialog({ kind: 'release', snapshot }, opener);
      return;
    }
    void executeSessionAction('release', snapshot);
  }

  function openResume(session: SessionView, opener?: HTMLElement | null) {
    openDialog({ kind: 'resume', snapshot: snapshotAction(session) }, opener);
  }

  function openDrop(session: SessionView, opener?: HTMLElement | null) {
    openDialog({ kind: 'drop', snapshot: snapshotAction(session) }, opener);
  }

  function openRevoke(grant: GrantView, opener?: HTMLElement | null) {
    openDialog({ kind: 'revoke', grant }, opener);
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = escapeTarget({
        dialogOpen: dialog !== null,
        drawerOpen: detailId !== null,
        busy,
        isComposing: event.isComposing,
      });
      if (target === null) return;
      event.preventDefault();
      if (target === 'dialog') closeDialog();
      else closeDetail();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  useEffect(() => {
    if (!notice) return;
    const ms = noticeAutoDismissMs(notice.kind);
    if (ms === null) return;
    const timer = window.setTimeout(() => setNotice(null), ms);
    return () => window.clearTimeout(timer);
  }, [notice]);

  if (!loadedOnce) {
    return (
      <main className="min-h-screen bg-slate-50 text-slate-900">
        <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
          <h1 className="text-base font-semibold">OpenDolphin</h1>
          <p className="mt-4 text-slate-600">Đang tải…</p>
        </div>
      </main>
    );
  }

  const badge = headerBadge({
    hasOverview: overview !== null,
    offline,
    criticalAlerts: overview?.counts.criticalAlerts ?? 0,
    warningAlerts: overview?.counts.warningAlerts ?? 0,
  });
  const tabs = overview ? tabCounts(overview) : null;
  const agentsGrouped = overview
    ? groupAgents(overview.agents)
    : { active: [] as AgentView[], idle: [] as AgentView[] };
  const grantsGrouped = overview
    ? groupGrants(overview.grants)
    : { active: [] as GrantView[], revoked: [] as GrantView[] };

  const dialogTitle = !dialog
    ? ''
    : dialog.kind === 'release'
      ? `Gỡ lease — ${dialog.snapshot.changeName}`
      : dialog.kind === 'resume'
        ? `Cho chạy tiếp — ${dialog.snapshot.changeName}`
        : dialog.kind === 'drop'
          ? `Hủy change — ${dialog.snapshot.changeName}`
          : `Thu hồi kết nối — ${dialog.grant.clientName}`;

  return (
    <main className="min-h-screen bg-slate-50 text-slate-900">
      <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
        <header className="flex flex-wrap items-center justify-between gap-2 sm:flex-nowrap">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="text-base font-semibold">OpenDolphin</h1>
            {overview && (
              <span className="font-mono text-xs text-slate-500" title={overview.serverTime}>
                {clockLabel(overview.serverTime)}
              </span>
            )}
            {badge && (
              <span
                className={`rounded-md border px-1.5 py-0.5 text-xs font-semibold ${BADGE_CLASS[badge.tone]}`}
              >
                {badge.label}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <label className="flex items-center gap-1.5 text-xs">
              <span className="text-slate-600">Project</span>
              <select
                aria-label="Lọc theo project"
                value={project}
                onChange={(event) => setProject(event.target.value)}
                className={`min-h-9 max-w-[12rem] cursor-pointer rounded-md border border-slate-300 bg-white px-2 py-1 text-xs sm:text-sm ${FOCUS_CLASS}`}
              >
                <option value="">Tất cả project</option>
                {(overview?.projects ?? []).map((item) => (
                  <option key={item.id} value={item.slug}>
                    {item.name} ({item.slug})
                  </option>
                ))}
              </select>
            </label>
            {overview?.truncated.projects && (
              <span className="text-xs text-slate-500" title="Danh sách project đã bị cắt">
                (một phần)
              </span>
            )}
            <button
              type="button"
              onClick={() => void loadOverview()}
              className={`${BUTTON_CLASS} inline-flex items-center gap-1.5`}
            >
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5">
                <path
                  d="M15.5 8A6 6 0 1 0 16 12"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
                <path
                  d="M16 4.5V8h-3.5"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              Làm mới
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void logout()}
              className={BUTTON_CLASS}
            >
              Đăng xuất
            </button>
          </div>
        </header>

        {offline && (
          <div
            role="alert"
            className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
          >
            <span>
              {overview
                ? 'Mất kết nối tới máy chủ. Dữ liệu bên dưới là lần tải gần nhất.'
                : 'Mất kết nối tới máy chủ.'}
            </span>
            <button type="button" onClick={() => void loadOverview()} className={BUTTON_CLASS}>
              Thử lại
            </button>
          </div>
        )}

        {notice && (
          <div
            role={notice.kind === 'error' ? 'alert' : 'status'}
            aria-live={notice.kind === 'error' ? 'assertive' : 'polite'}
            className={`fixed inset-x-4 bottom-4 z-[60] flex items-start justify-between gap-2 rounded-md border p-3 text-sm shadow-lg sm:left-auto sm:right-4 sm:max-w-md ${
              notice.kind === 'error'
                ? 'border-red-300 bg-red-50 text-red-900'
                : 'border-emerald-300 bg-emerald-50 text-emerald-900'
            }`}
          >
            <span className="min-w-0 break-words">{notice.text}</span>
            <button type="button" onClick={() => setNotice(null)} className={`shrink-0 ${BUTTON_CLASS}`}>
              Đóng
            </button>
          </div>
        )}

        {bannerError && (
          <div className="mt-3">
            <ErrorBanner>{bannerError}</ErrorBanner>
          </div>
        )}

        {!overview ? (
          <section className="mt-4 rounded-lg border border-slate-200 bg-white p-4">
            <p className="text-slate-700">
              {offline ? 'Chưa tải được dữ liệu từ máy chủ.' : 'Chưa có dữ liệu.'}
            </p>
            <button
              type="button"
              onClick={() => void loadOverview()}
              className={`mt-3 ${PRIMARY_BUTTON_CLASS}`}
            >
              Thử lại
            </button>
          </section>
        ) : isEmptySystem(overview) ? (
          <section className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
            <h2 className="text-base font-semibold">Chưa có gì để theo dõi</h2>
            <p className="mt-2">
              Hãy cấu hình MCP cho Antigravity: mở cửa sổ Worker trỏ tới{' '}
              <code className="break-all rounded bg-white px-1">
                {window.location.origin}/worker/mcp
              </code>
              , hoặc cửa sổ Reviewer trỏ tới{' '}
              <code className="break-all rounded bg-white px-1">
                {window.location.origin}/reviewer/mcp
              </code>
              . Sau khi kết nối, cửa sổ và change sẽ xuất hiện tại đây.
            </p>
          </section>
        ) : (
          <>
            <CountStrip counts={overview.counts} />

            {overview.alerts.length > 0 && (
              <section className="mt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-800">Cần chú ý</h2>
                  {overview.truncated.alerts && (
                    <span className="text-xs text-slate-500">
                      Đang hiển thị một phần cảnh báo
                    </span>
                  )}
                </div>
                <div className="mt-2 divide-y overflow-hidden rounded-md border border-slate-200 bg-white">
                  {overview.alerts.map((alert, index) => (
                    <AlertRow
                      key={`${alert.kind}-${alert.session.id}-${alert.since}-${index}`}
                      alert={alert}
                      stopRuleRounds={overview.stopRuleRounds}
                      serverTime={overview.serverTime}
                      onOpenSession={openDetail}
                      onRelease={requestRelease}
                      busy={busy}
                    />
                  ))}
                </div>
              </section>
            )}

            {tabs && (
              <section className="mt-4">
                <div
                  role="tablist"
                  aria-label="Các khối dashboard"
                  className="flex flex-wrap gap-1 border-b border-slate-200"
                >
                  {(
                    [
                      { id: 'change', label: 'Change', count: tabs.change },
                      { id: 'agent', label: 'Agent', count: tabs.agent },
                      { id: 'connections', label: 'Kết nối', count: tabs.connections },
                    ] as const
                  ).map((item) => {
                    const active = tab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setTab(item.id)}
                        className={`-mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${
                          active
                            ? 'border-slate-900 font-semibold text-slate-900'
                            : 'border-transparent text-slate-600 hover:text-slate-900'
                        } ${FOCUS_CLASS} ${MOTION_CLASS}`}
                      >
                        {item.label}
                        <span
                          className={`rounded px-1.5 py-0.5 text-xs font-semibold ${
                            active ? 'bg-slate-900 text-white' : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {item.count.label}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {tab === 'change' && (
                  <div role="tabpanel" className="mt-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-slate-700">
                        <input
                          type="checkbox"
                          checked={includeFinished}
                          onChange={(event) => setIncludeFinished(event.target.checked)}
                          className={`h-4 w-4 cursor-pointer accent-slate-900 ${FOCUS_CLASS}`}
                        />
                        Hiện đã kết thúc
                      </label>
                      {overview.truncated.sessions && (
                        <span className="text-xs text-slate-500">
                          Đang hiển thị một phần danh sách change
                        </span>
                      )}
                    </div>
                    {overview.sessions.length === 0 ? (
                      <p className="mt-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-600">
                        {project.length > 0 || includeFinished
                          ? 'Không có change nào khớp bộ lọc.'
                          : 'Chưa có change nào.'}
                      </p>
                    ) : (
                      <div className="mt-2 divide-y overflow-hidden rounded-md border border-slate-200 bg-white">
                        {overview.sessions.map((session) => (
                          <ChangeRow
                            key={session.id}
                            session={session}
                            serverTime={overview.serverTime}
                            onOpen={openDetail}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {tab === 'agent' && (
                  <div role="tabpanel" className="mt-3">
                    {overview.truncated.agents && (
                      <p className="text-xs text-slate-500">
                        Đang hiển thị một phần danh sách tiến trình Agent
                      </p>
                    )}
                    {overview.agents.length === 0 ? (
                      <p className="mt-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-600">
                        Chưa có cửa sổ Agent nào đang kết nối.
                      </p>
                    ) : (
                      <>
                        {agentsGrouped.active.length > 0 && (
                          <div className="mt-2 divide-y overflow-hidden rounded-md border border-slate-200 bg-white">
                            {agentsGrouped.active.map((agent) => (
                              <AgentRow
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
                        {agentsGrouped.idle.length > 0 && (
                          <div className="mt-2">
                            <button
                              type="button"
                              onClick={() => setShowIdle((value) => !value)}
                              className={BUTTON_CLASS}
                            >
                              {showIdle
                                ? `Ẩn ${agentsGrouped.idle.length} cửa sổ đang nghỉ`
                                : `Hiện ${agentsGrouped.idle.length} cửa sổ đang nghỉ`}
                            </button>
                            {showIdle && (
                              <div className="mt-2 divide-y overflow-hidden rounded-md border border-slate-200 bg-white">
                                {agentsGrouped.idle.map((agent) => (
                                  <AgentRow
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
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {tab === 'connections' && (
                  <div role="tabpanel" className="mt-3">
                    {overview.truncated.grants && (
                      <p className="text-xs text-slate-500">
                        Đang hiển thị một phần danh sách kết nối
                      </p>
                    )}
                    {overview.grants.length === 0 ? (
                      <p className="mt-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-600">
                        Chưa có kết nối nào được cấp.
                      </p>
                    ) : (
                      <>
                        {grantsGrouped.active.length > 0 && (
                          <div className="mt-2 divide-y overflow-hidden rounded-md border border-slate-200 bg-white">
                            {grantsGrouped.active.map((grant) => (
                              <GrantRow
                                key={grant.id}
                                grant={grant}
                                serverTime={overview.serverTime}
                                onRevoke={openRevoke}
                                busy={busy}
                              />
                            ))}
                          </div>
                        )}
                        {grantsGrouped.revoked.length > 0 && (
                          <div className="mt-2">
                            <button
                              type="button"
                              onClick={() => setShowRevoked((value) => !value)}
                              className={BUTTON_CLASS}
                            >
                              {showRevoked
                                ? `Ẩn ${grantsGrouped.revoked.length} kết nối đã thu hồi`
                                : `Hiện ${grantsGrouped.revoked.length} kết nối đã thu hồi`}
                            </button>
                            {showRevoked && (
                              <div className="mt-2 divide-y overflow-hidden rounded-md border border-slate-200 bg-white">
                                {grantsGrouped.revoked.map((grant) => (
                                  <GrantRow
                                    key={grant.id}
                                    grant={grant}
                                    serverTime={overview.serverTime}
                                    onRevoke={openRevoke}
                                    busy={busy}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {detailId !== null && (
          <DetailDrawer
            detailId={detailId}
            detail={detail}
            loading={detailLoading}
            error={detailError}
            busy={busy}
            agents={overview?.agents ?? []}
            showAllEvents={showAllEvents}
            onShowAllEvents={() => setShowAllEvents(true)}
            onClose={closeDetail}
            onRetry={() => void loadDetail(detailId)}
            onRelease={requestRelease}
            onResume={openResume}
            onDrop={openDrop}
          />
        )}

        {dialog && (
          <DialogShell title={dialogTitle} onClose={closeDialog} busy={busy}>
            {dialog.kind === 'release' && (
              <ReleaseDialogBody
                snapshot={dialog.snapshot}
                serverTime={serverTime}
                error={dialogError}
                busy={busy}
                onCancel={closeDialog}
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
                onCancel={closeDialog}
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
                onCancel={closeDialog}
                onConfirm={() => void executeSessionAction('drop', dialog.snapshot, dialogReason)}
              />
            )}
            {dialog.kind === 'revoke' && (
              <div>
                <p className="text-sm text-slate-700 break-words">
                  Thu hồi kết nối của <strong>{dialog.grant.clientName}</strong> (
                  {dialog.grant.username}, {agentRoleLabel(dialog.grant.role)}). Các cửa sổ trực thuộc
                  ({dialog.grant.agentCount}) sẽ mất kết nối, vé chờ bị xóa và lease còn giữ sẽ được
                  nhả.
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
                    onClick={closeDialog}
                    className={BUTTON_CLASS}
                  >
                    Hủy
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void executeRevoke(dialog.grant)}
                    className={DANGER_BUTTON_CLASS}
                  >
                    Xác nhận thu hồi
                  </button>
                </div>
              </div>
            )}
          </DialogShell>
        )}
      </div>
    </main>
  );
}

function DetailDrawer({
  detailId,
  detail,
  loading,
  error,
  busy,
  agents,
  showAllEvents,
  onShowAllEvents,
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
  agents: readonly AgentView[];
  showAllEvents: boolean;
  onShowAllEvents: () => void;
  onClose: () => void;
  onRetry: () => void;
  onRelease: (session: SessionView, opener?: HTMLElement | null) => void;
  onResume: (session: SessionView, opener?: HTMLElement | null) => void;
  onDrop: (session: SessionView, opener?: HTMLElement | null) => void;
}) {
  const asideRef = useRef<HTMLElement>(null);
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    asideRef.current?.focus();
  }, []);
  const guidance = detail ? ownerGuidance(detail.session.state) : null;
  const actions = detail
    ? availableSessionActions(detail.session.state, detail.session.resumeState)
    : null;
  const hasActions = actions !== null && (actions.release || actions.resume || actions.drop);
  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/30"
      onMouseDown={(event) => {
        downOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && downOnBackdrop.current) onClose();
        downOnBackdrop.current = false;
      }}
    >
      <aside
        ref={asideRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Chi tiết change ${detail ? detail.session.changeName : detailId}`}
        className="h-full w-full max-w-xl overflow-y-auto bg-white p-4 shadow-xl outline-none sm:p-5"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-semibold break-words">
            {detail ? `${detail.session.project.slug} / ${detail.session.changeName}` : 'Chi tiết change'}
          </h2>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={`shrink-0 ${BUTTON_CLASS}`}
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
              className={`mt-2 ${BUTTON_CLASS}`}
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
                {roundLabel(detail.session.state, detail.session.round)} ·{' '}
                {stageFor(detail.session.state).kitStep}
                {turnText(detail.session.state) &&
                  ` · Tới lượt: ${turnText(detail.session.state)}`}
              </p>
              <div className="mt-2">
                <StageBar state={detail.session.state} resumeState={detail.session.resumeState} />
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
                    </div>
                  );
                })}
              </div>
            )}

            {guidance && (
              <section className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
                <h3 className="font-semibold">Hướng dẫn bước của Owner</h3>
                <p className="mt-1 break-words">{guidance}</p>
              </section>
            )}

            {hasActions && actions && (
              <section>
                <h3 className="text-sm font-semibold">Thao tác</h3>
                <div className="mt-2 flex flex-wrap gap-2">
                  {actions.release && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={(event) => onRelease(detail.session, event.currentTarget)}
                      className={AMBER_BUTTON_CLASS}
                    >
                      Gỡ lease
                    </button>
                  )}
                  {actions.resume && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={(event) => onResume(detail.session, event.currentTarget)}
                      className={PRIMARY_BUTTON_CLASS}
                    >
                      Cho chạy tiếp
                    </button>
                  )}
                  {actions.drop && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={(event) => onDrop(detail.session, event.currentTarget)}
                      className={`border-red-300 bg-red-50 text-red-800 hover:bg-red-100 ${BUTTON_CLASS}`}
                    >
                      Hủy change
                    </button>
                  )}
                </div>
              </section>
            )}

            <section>
              <h3 className="text-sm font-semibold">Thông tin Git</h3>
              <dl className="mt-1 grid grid-cols-1 gap-1 text-xs text-slate-700">
                <div className="break-all">
                  <dt className="inline font-medium">Nhánh: </dt>
                  <dd className="inline">{detail.session.branch}</dd>
                </div>
                <div>
                  <dt className="inline font-medium">Commit mong đợi: </dt>
                  <dd className="inline font-mono" title={detail.session.expectedSha}>
                    {shortSha(detail.session.expectedSha)}
                  </dd>
                </div>
                {detail.session.reportFile !== null && (
                  <div className="break-all">
                    <dt className="inline font-medium">File báo cáo: </dt>
                    <dd className="inline">{detail.session.reportFile}</dd>
                  </div>
                )}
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

            {(detail.session.summary !== null ||
              detail.session.progressNote !== null ||
              detail.session.blockReason !== null) && (
              <section>
                <h3 className="text-sm font-semibold">Tóm tắt bàn giao</h3>
                {detail.session.summary !== null && (
                  <p className="mt-1 text-sm text-slate-700">
                    <UntrustedText value={detail.session.summary} />
                  </p>
                )}
                {detail.session.progressNote !== null && (
                  <p className="mt-1 text-xs text-slate-700">
                    Bước con mới nhất:{' '}
                    <UntrustedText value={detail.session.progressNote} className="inline" />
                  </p>
                )}
                {detail.session.blockReason !== null && (
                  <p className="mt-1 text-xs text-red-800">
                    Lý do chặn:{' '}
                    <UntrustedText value={detail.session.blockReason} className="inline" />
                    {detail.session.resumeState &&
                      ` · Quay lại: ${stateLabel(detail.session.resumeState)}`}
                  </p>
                )}
              </section>
            )}

            <section>
              <h3 className="text-sm font-semibold">Dòng thời gian sự kiện</h3>
              {detail.events.length === 0 ? (
                <p className="mt-1 text-sm text-slate-600">Chưa có sự kiện nào.</p>
              ) : (
                <>
                  <ol className="mt-2 divide-y rounded-md border border-slate-200 bg-white">
                    {visibleEvents(detail.events, showAllEvents).map((event) => {
                      const transition =
                        event.fromState !== null && event.fromState !== event.toState
                          ? `${stateLabel(event.fromState)} → ${stateLabel(event.toState)}`
                          : stateLabel(event.toState);
                      return (
                        <li key={event.id} className="min-w-0 p-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold break-words">
                              {eventLabel(event.event)}
                            </span>
                            <span className="text-slate-600">{transition}</span>
                            <span className="text-slate-500">Round {event.round}</span>
                            <span className="text-slate-500">
                              {elapsedLabel(event.createdAt, detail.serverTime)}
                            </span>
                          </div>
                          {event.summary !== null && (
                            <p className="mt-1 text-slate-700 break-words">
                              <UntrustedText value={event.summary} className="inline" />
                            </p>
                          )}
                          {event.commitSha !== null && (
                            <p className="mt-1 text-slate-600">
                              Commit:{' '}
                              <span className="font-mono" title={event.commitSha}>
                                {shortSha(event.commitSha)}
                              </span>
                            </p>
                          )}
                          {event.reportFile !== null && (
                            <p className="mt-1 text-slate-600 break-all">
                              Báo cáo: {event.reportFile}
                            </p>
                          )}
                          <p className="mt-1 text-slate-500 break-words">
                            Người ghi:{' '}
                            {eventActorName(event.agentId, agents, detail.session.holder)}
                          </p>
                        </li>
                      );
                    })}
                  </ol>
                  {detail.events.length > EVENT_PAGE_SIZE && !showAllEvents && (
                    <button
                      type="button"
                      onClick={onShowAllEvents}
                      className={`mt-2 ${BUTTON_CLASS}`}
                    >
                      Xem tất cả ({detail.events.length})
                    </button>
                  )}
                </>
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
          <p className="mt-2">Cửa sổ này sẽ nhận LEASE_LOST và phải dừng lại.</p>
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
        <button type="button" disabled={busy} onClick={onCancel} className={BUTTON_CLASS}>
          Hủy
        </button>
        <button type="button" disabled={busy} onClick={onConfirm} className={AMBER_BUTTON_CLASS}>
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
          className={`mt-1 w-full rounded-md border border-slate-300 px-3 py-2 ${FOCUS_CLASS}`}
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
        <button type="button" disabled={busy} onClick={onCancel} className={BUTTON_CLASS}>
          Hủy
        </button>
        <button
          type="button"
          disabled={busy || !check.ok}
          onClick={onConfirm}
          className={danger ? DANGER_BUTTON_CLASS : PRIMARY_BUTTON_CLASS}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}
