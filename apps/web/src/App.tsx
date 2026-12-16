const TITLES: Record<string, string> = {
  '/connect/login': 'Đăng nhập',
  '/connect/consent': 'Cho phép kết nối',
};

export function App() {
  return (
    <main className="mx-auto max-w-sm p-8">
      <h1 className="text-2xl font-semibold">OpenDolphin</h1>
      <p className="mt-2 text-slate-600">{TITLES[location.pathname] ?? 'Không có trang này'}</p>
    </main>
  );
}
