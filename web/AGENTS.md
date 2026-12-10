# Web Workspace Rules (`web/`)

Read [PRODUCT.md](PRODUCT.md) and [DESIGN.md](DESIGN.md) before changing behavior or UI.

## Layer Boundaries (Enforced by Oxlint + `check-guardrails.ts`)

- `src/components/ui/**` and `src/components/shared/**`: Pure presentation. Must NOT import from `@/features/**`, `@/app/**`, `@/api/**`, or `@connectrpc/*` (including relative paths).
- `src/features/**`: Screen behavior. Consume services exclusively via `useServices()` / `useAuth()` from `@/app/app-context`. Must NOT import `@connectrpc/*` or `@/api/gen/**` directly.
- `src/api/**`: Owns ConnectRPC transport (`workspaceApis.ts`) and isolated unit-test mocks (`mockApis.ts`). Never hand-edit `src/api/gen/**` (regenerate via `make proto`).

## Design, Accessibility & Diagnostics

- **Tokens only:** Use semantic CSS role tokens from `src/index.css` (`bg-background`, `bg-card`, `text-foreground`, `text-muted-foreground`, `bg-primary`, `text-destructive`). Do not use raw Tailwind color palettes (`bg-blue-500`, `text-slate-600`), `#hex`/`rgb`/`hsl`/`oklch` literals, or inline color styles in `src/features/**`.
- **Dark mode & skeletons:** Support both light and dark schemes (`color-scheme: light dark` and `[data-scheme]`). Use semantic `<LoadingState />` skeletons (`aria-busy="true"`) rather than blank spinners.
- **Diagnostics:** Call `record(event)` and `recordError(event)` from `@/diagnostics/diagnostics`. Raw `console.*` calls are banned in `src/**` outside `diagnostics.ts` and test/story files.
- **KISS & viewports:** Keep one primary headline and one primary CTA per screen. Verify layout and keyboard focus at desktop, mobile, and 320px widths (`e2e/accessibility.spec.ts`).

## Verification

Run from repo root (`make check-web`) or inside `web/`:
```sh
bun run lint && bun run typecheck && bun run test && bun run build
```
For full E2E + axe verification against Rust + PostgreSQL: `bun run test:e2e:check`.
