# OpenDolphin

Tells the right agent window that it is its turn, in the OpenSpec-Workflow-Kit process. A pnpm monorepo: `apps/server` (NestJS 12, SQLite through Prisma 7), `apps/web` (React 19, Vite, Tailwind), later `scripts/dolphin` (Python 3.11+, standard library only).

## Sources of truth

1. The ticket in `specs/tickets/NN-*.md` (new tickets go there too, with the next number): its acceptance criteria and notes say what is done. Notes marked "Bổ sung so với spec" override the spec.
2. The spec sections that ticket links to in `specs/`. Read only those sections. `specs/00-INDEX-AND-BUILD-PLAN.md` section 3 holds the settled decisions: do not reopen them.

Docs and tickets are in Vietnamese. Code, comments, log and error messages are in English; text the user sees in the web app is in Vietnamese.

## Commands

| Command | Use |
| :--- | :--- |
| `pnpm typecheck`, `pnpm test`, `pnpm build` | Whole repo. Add `--filter @opendolphin/server` or `@opendolphin/web` for one app |
| `pnpm test:compose` | Builds and tests the real Docker stack on port 18787, then removes it (about 1 minute) |
| `node scripts/autopilot.mjs verify` | The full gate: all of the above |

## Rules

- pnpm only, never npm, npx or yarn. Add a dependency only when the ticket or the spec calls for it, pinned to the major version in `specs/00-INDEX-AND-BUILD-PLAN.md` section 4. A package with an install script must be listed in `allowBuilds` in `pnpm-workspace.yaml`.
- ESM: relative imports in `apps/server` end in `.js`. Strict TypeScript: no `any`, no `@ts-ignore`.
- Configuration is read once, in `apps/server/src/config/env.ts`. A new variable also goes into `.env.example`, `docker-compose.yml` and `specs/07-DOCKER-COMPOSE-AND-INFRA.md`.
- Every write to `ChangeSession` uses the optimistic lock of `specs/02-DATABASE.md` section 3. Tests of races use several processes on one SQLite file, not several promises.
- Secrets, tokens and codes are stored only as hashes and never logged. Never read, print or commit `.env` files.
- Never swallow an error: handle it, rethrow it or log it with context.
- Every acceptance criterion that can be automated has a test that fails without the code. No `.only` or `.skip`, no test that only checks a mock.
- Keep changes to what the ticket asks. No drive-by refactoring, no unused options, no leftover debug output.
