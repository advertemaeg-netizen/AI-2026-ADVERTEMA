# Mudrik brand — visual identity handoff

Extracted from the approved brand preview. These are the exact values, not approximations.
Do not re-derive colours, redraw the mark, or substitute the font.

## Scope of this pass

Visual only: logo, colours, typography.

**Out of scope:** navigation, page structure, component layout. That comes after the
Meta resubmission. Do not move or restructure anything.

The product name stays "Mudrik AI" / "مدرك" and the domain stays app.mudrik-ai.com.
Nothing about the Meta app configuration changes.

## Files

| File | What it is |
|---|---|
| `brand-tokens.css` | The full `:root` token block. Colours, radii, sidebar width, shadow. |
| `mark.svg` | The icon alone (the bar/chart mark). Use for the favicon, app icon, and the collapsed sidebar. |
| `wordmark.svg` | The full lockup: مُدرك above mudrik.ai. Use for the login screen and the expanded sidebar. |

Both SVGs use `fill="currentColor"`, so they take the colour of their container.
On the dark surface (`--ink`) set the colour to `--turq` or `--mist`; on light set it to `--ink`.

## Typography

```html
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Readex+Pro:wght@300;400;500;600;700&display=swap" rel="stylesheet">
```

```css
font-family:'Readex Pro',system-ui,-apple-system,'Segoe UI',sans-serif;
```

Readex Pro covers Arabic and Latin in one family, which is why it was chosen —
the dashboard runs in both languages and must not switch typeface between them.

## Colour roles

- `--ink` `#031E25` — the dark surface: sidebar, primary buttons, the assistant's message bubble
- `--turq` `#00F5DF` — the accent: primary action, active state, highlights. High chroma; use it sparingly and never for body text on white
- `--mist` `#F1FFFD` — the pale tint for surfaces sitting on the dark
- `--bg` `#F4F8F9` — the page background
- `--line` / `--line-soft` — borders and dividers
- `--muted` / `--muted-2` — secondary and tertiary text

Channel and status colours — `--green`, `--rose`, `--amber`, `--blue`, `--violet` — each
have a matching soft tint suffixed `-s` for backgrounds (e.g. `--green-s`).
Status must never be carried by colour alone; keep the text label.

## Rules

- Define the tokens in one place. No hard-coded hex scattered through components.
- Light and dark mode must both still work after the change.
- The comments tab was verified working live on 10 December. Re-run the UI consistency
  checks on it afterwards and confirm nothing moved.
- `npm run check` must pass before any commit.
- No new Arabic strings. If you think one is needed, ask first.

Report the plan and the files you will touch before changing anything.
