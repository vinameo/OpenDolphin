import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  consentErrorMessage,
  consentQuestion,
  EXPIRED_MESSAGE,
  isRole,
  isSafeConsentRedirect,
  isSafeLoginRedirect,
  loginErrorMessage,
  roleView,
  type Role,
} from './view-model';
import { AdminLoginPage, DashboardPage } from './AdminPages';

interface RequestInfo {
  clientName: string;
  redirectHost: string;
  redirectOrigin: string;
  isLoopbackRedirect: boolean;
  role: Role;
  expiresAt: string;
}

interface ApiResult {
  ok: boolean;
  status: number;
  data: unknown;
}

async function postJson(path: string, body: unknown): Promise<ApiResult> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
  });
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { ok: response.ok, status: response.status, data };
}

function readRequestInfo(data: unknown): RequestInfo | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  if (
    typeof record.clientName !== 'string' ||
    typeof record.redirectHost !== 'string' ||
    !isRole(record.role) ||
    typeof record.expiresAt !== 'string'
  ) {
    return null;
  }
  return {
    clientName: record.clientName,
    redirectHost: record.redirectHost,
    redirectOrigin:
      typeof record.redirectOrigin === 'string' && record.redirectOrigin.length > 0
        ? record.redirectOrigin
        : record.redirectHost,
    isLoopbackRedirect: record.isLoopbackRedirect === true,
    role: record.role,
    expiresAt: record.expiresAt,
  };
}

function readRedirectUrl(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  return typeof record.redirectUrl === 'string' ? record.redirectUrl : null;
}

function currentReqId(): string {
  return new URLSearchParams(window.location.search).get('req_id') ?? '';
}

function ErrorMessage({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mt-4 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">
      {children}
    </p>
  );
}

function Loading() {
  return <p className="mt-4 text-slate-600">Đang tải…</p>;
}

function LoginPage() {
  const reqId = currentReqId();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [request, setRequest] = useState<RequestInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!reqId) {
      setError(EXPIRED_MESSAGE);
      setLoaded(true);
      return () => { cancelled = true; };
    }
    fetch(`/oauth/request/${encodeURIComponent(reqId)}`, { credentials: 'same-origin' })
      .then(async (response) => {
        const data: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok) {
          setError(loginErrorMessage(response.status, data));
          return;
        }
        const info = readRequestInfo(data);
        if (!info) setError('Không thể đọc yêu cầu đăng nhập. Hãy thử lại.');
        else setRequest(info);
      })
      .catch(() => {
        if (!cancelled) setError('Không thể kết nối tới máy chủ. Hãy thử lại.');
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => { cancelled = true; };
  }, [reqId]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const result = await postJson('/oauth/login', { reqId, username, password });
      const redirectUrl = result.ok ? readRedirectUrl(result.data) : null;
      if (redirectUrl && isSafeLoginRedirect(redirectUrl)) {
        window.location.assign(redirectUrl);
        return;
      }
      setError(result.ok ? 'Không thể chuyển trang.' : loginErrorMessage(result.status, result.data));
    } catch {
      setError('Không thể kết nối tới máy chủ. Hãy thử lại.');
    } finally {
      setSubmitting(false);
    }
  }

  if (!loaded) return <Loading />;

  const role = request ? roleView(request.role) : null;

  return (
    <section className="mt-4">
      <h2 className="text-xl font-semibold">Đăng nhập</h2>
      {role && (
        <div className="mt-3">
          <span className={`inline-block rounded-md border px-3 py-1 text-sm font-semibold ${role.badgeClass}`}>
            {role.label}
          </span>
        </div>
      )}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      {request && (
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
            disabled={submitting}
            className="w-full rounded-md bg-slate-900 px-4 py-2.5 font-semibold text-white disabled:opacity-60"
          >
            Tiếp tục
          </button>
        </form>
      )}
    </section>
  );
}

function ConsentPage() {
  const reqId = currentReqId();
  const [info, setInfo] = useState<RequestInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!reqId) {
      setError(consentErrorMessage(410, { error: 'request_expired' }));
      setLoaded(true);
      return () => { cancelled = true; };
    }
    fetch(`/oauth/request/${encodeURIComponent(reqId)}`, { credentials: 'same-origin' })
      .then(async (response) => {
        const data: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok) {
          setError(consentErrorMessage(response.status, data));
          return;
        }
        const parsed = readRequestInfo(data);
        if (!parsed) setError('Không thể đọc yêu cầu kết nối. Hãy thử lại.');
        else setInfo(parsed);
      })
      .catch(() => {
        if (!cancelled) setError('Không thể kết nối tới máy chủ. Hãy thử lại.');
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => { cancelled = true; };
  }, [reqId]);

  async function decide(allow: boolean) {
    setError(null);
    setSubmitting(true);
    try {
      const result = await postJson('/oauth/consent', { reqId, allow });
      const redirectUrl = result.ok ? readRedirectUrl(result.data) : null;
      if (redirectUrl && isSafeConsentRedirect(redirectUrl)) {
        window.location.assign(redirectUrl);
        return;
      }
      setError(result.ok ? 'Không thể chuyển trang.' : consentErrorMessage(result.status, result.data));
    } catch {
      setError('Không thể kết nối tới máy chủ. Hãy thử lại.');
    } finally {
      setSubmitting(false);
    }
  }

  if (!loaded) return <Loading />;

  const role = info ? roleView(info.role) : null;

  return (
    <section className="mt-4">
      <h2 className="text-xl font-semibold">Cho phép kết nối</h2>
      {error && <ErrorMessage>{error}</ErrorMessage>}
      {info && role && (
        <>
          <h3
            aria-label={consentQuestion(info.clientName, info.role)}
            className="mt-4 text-lg leading-relaxed text-slate-800"
          >
            Cho <strong>{info.clientName}</strong> kết nối với vai trò <strong>{role.label}</strong>?
          </h3>
          <div className={`mt-4 inline-flex rounded-lg border-2 px-5 py-3 text-3xl font-bold ${role.badgeClass}`}>
            {role.label}
          </div>
          <p className="mt-4 text-sm text-slate-600">
            Địa chỉ nhận mã: <code className="rounded bg-slate-100 px-1 py-0.5">{info.redirectOrigin}</code>
          </p>
          {info.isLoopbackRedirect && (
            <p className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
              Lưu ý: Mã xác thực sẽ được gửi về cổng cục bộ (HTTP loopback) trên máy này. Chỉ cho phép nếu chính bạn vừa khởi tạo kết nối.
            </p>
          )}
          <div className="mt-6 flex gap-3">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide(true)}
              className="flex-1 rounded-md bg-slate-900 px-4 py-2.5 font-semibold text-white disabled:opacity-60"
            >
              Cho phép
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide(false)}
              className="flex-1 rounded-md border border-slate-300 px-4 py-2.5 font-semibold text-slate-700 disabled:opacity-60"
            >
              Từ chối
            </button>
          </div>
        </>
      )}
    </section>
  );
}

export function App() {
  const path = window.location.pathname;
  if (path === '/login') return <AdminLoginPage />;
  if (path === '/') return <DashboardPage />;

  let content: ReactNode;
  if (path === '/connect/login') content = <LoginPage />;
  else if (path === '/connect/consent') content = <ConsentPage />;
  else content = <p className="mt-4 text-slate-600">Không có trang này</p>;

  return (
    <main className="mx-auto max-w-md p-8">
      <h1 className="text-2xl font-semibold">OpenDolphin</h1>
      {content}
    </main>
  );
}
