# Facto — Design System (`DESIGN.md`)

Mode: **Operate** (Developer IDE / Agent Control Plane, informed by Orca ADE & Impeccable craft floor).

## Spatial Architecture
- **One Seamless Full-Viewport Surface:** `100vh` flush layout. Zero outer margins, zero floating panel gaps, zero nested cards.
- **Hairline Pane Separation:** Panes meet edge-to-edge along `1px solid var(--border)` dividers (top 40px utility bar, collapsible 50% left PM Studio, flush SDLC columns, flush 2-pane Task Session, flush sidebar+content Settings pages).
- **4px Strict Rhythm:** Dense, legible developer proportions (`8px`/`12px`/`16px` internal padding).

## Color System (OKLCH Quiet Monochrome — Dark-First Default)
- **Dark:** Base `oklch(0.145 0.006 260)`, Chrome `oklch(0.125 0.006 260)`, Surface `oklch(0.165 0.007 260)`, Elevated `oklch(0.195 0.008 260)`, Hover `oklch(0.215 0.009 260)`, Hairline `oklch(1 0 0 / 0.09)`.
- **Light:** Base `oklch(0.985 0.002 260)`, Chrome `oklch(0.965 0.003 260)`, Surface `oklch(1 0 0)`, Elevated `oklch(0.95 0.004 260)`, Hover `oklch(0.935 0.005 260)`, Hairline `oklch(0 0 0 / 0.09)`.
- **Accent & Semantic Punctuation:** Indigo `oklch(0.65 0.16 264)` (focus & gates), Emerald `oklch(0.72 0.15 162)` (live/passed), Amber `oklch(0.78 0.15 75)` (needs human input), Rose `oklch(0.66 0.19 20)` (error/blocked).

## Craft Floor Rules Enforced
- No nested cards, no floating boxes with outer margins, no one-sided accent bars on rounded containers, no decorative glass/blur or zero-offset halos, no kickers/eyebrows above headings, no emoji icons (uniform `1.5px`-stroke SVG icons only).
- Browser chrome themed: `::selection`, `caret-color`, thin custom scrollbars, focus-visible rings, and `tabular-nums` for SHAs, ports, tokens, and costs.
