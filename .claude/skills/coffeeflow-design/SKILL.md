---
name: coffeeflow-design
description: CoffeeFlow's design system (warm paper, hairline borders, Minuto olive as the only accent, Heebo, RTL). Use before writing or restyling any UI in this repo, in the CoffeeFlow app (src/) or the marketing dashboard (dashboard/): a new page, component, table, form, KPI, button, colour, spacing, icon or CSS change. Not for edge functions, emails or SEO content.
---

# CoffeeFlow design system

The source of truth is **`.interface-design/system.md`** at the repo root. Read it in full
before any UI work. This skill does not repeat its values, so the two can never drift apart.
If the work needs a pattern that file doesn't cover, or it means breaking one of its rules,
stop and ask the developer. Do not invent a new look.

The approved mockup is `docs/design/coffeeflow-redesign/after.html`.

## Where the tokens live

| App | Tokens | Shared components |
|-----|--------|-------------------|
| CoffeeFlow (`src/`, CRA + plain CSS) | `:root` in `src/App.css` | `PageHeader`, `Card`, `Tag`, `Kpi` in `src/components/shared/ui.jsx` |
| Dashboard (`dashboard/`, Vite + Tailwind 4) | `@theme` in `dashboard/src/index.css` (the `brand-*` and `surface-*` scales are remapped to the same palette) | `dashboard/src/components/shared/` (`cockpit.tsx`, `KPICard.tsx`, `NeedsYou.tsx`, `ProgressBar.jsx`, `Sidebar.tsx`) |

Reuse these before writing a new component.

## Checklist before you finish

- [ ] No new hex values. Only tokens (`var(--…)` in the app, `brand-*` / `surface-*` utilities in the dashboard).
- [ ] Olive marks only the primary action and the current location (active nav). Nothing else.
- [ ] Depth comes from hairline borders. Shadows only on floating layers (menus, drawer, toasts, modals).
- [ ] Status shows as a small dot or tag, never a big coloured box.
- [ ] Every figure is tabular (`.num`, `td`, KPI values) and comes from real data, with a note saying where it comes from.
- [ ] Heebo only, sizes from the type scale in `system.md`.
- [ ] Icons are lucide-react, stroke 1.7, 16–18px, `aria-hidden` next to a text label. No emoji as icons.
- [ ] RTL: use logical properties (`inset-inline-*`, `margin-inline-*`, `padding-inline-*`) instead of left/right.
- [ ] Works on a phone (≤860px): stacking, full-width actions, 16px inputs, `.hide-sm` on secondary table columns.
- [ ] Hover styles only under `(hover:hover) and (pointer:fine)`. Focus shows the olive ring.
- [ ] Page-specific CSS goes in a page-scoped file, not in the foundation section of `App.css`.
- [ ] Loading shows static placeholders (`.skel`). A page never says "nothing needs attention" before data has loaded.
- [ ] Hebrew copy is gender-inclusive, has no em-dashes, and says "בית קלייה".

## When the system changes

If the developer approves a new pattern or decision, add it to `system.md`
(the Patterns section, plus a row in Decisions with the rationale and date) in the same PR.
