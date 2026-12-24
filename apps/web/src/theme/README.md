# Theme core

`builtin.ts` and imported VS Code theme data go through `resolveTheme`. It resolves a bounded set of
UI roles. `theme.ts` writes those roles as `--ui-*` properties on the document; `tailwind.css` exposes
them to components. `tokens.css` owns spacing, type, radius, control dimensions, shadows, and motion;
the selected style in `styles.ts` may override the type and radius scales and the control finish.

Use semantic utilities such as `bg-primary text-primary-foreground`, `bg-input-background
text-input-foreground`, and `bg-selection text-selection-foreground`. A supplied background must
travel with its foreground. Links use `text-link`, independently of button fill. Add a role only for a
distinct use with a source, fallback, and gallery example. `draft` aliases warning; shadcn names such
as destructive and ring are aliases too. The default Tailwind color palette is disabled.

## Registering a pair

The adapter accepts already resolved theme objects. For example, in application bootstrap:

```ts
import light from "./themes/example-light.json";
import dark from "./themes/example-dark.json";
import { resolveTheme } from "./resolve-theme";
import { installThemes } from "./theme";

installThemes({ light: resolveTheme(light, "light"), dark: resolveTheme(dark, "dark") });
```

Treat registered objects as immutable; replacing a theme requires resolving and installing a new
object.

## Installed themes

Lilac is the only bundled theme (`catalog.ts`). Every other theme is installed: Core reads theme
directories from `packages/surface-native/builtin-themes/` and `DATA_DIR/themes/`, validates them in
`packages/surface-native/src/themes.ts`, and serves them through `appearance.themes`. The wire format
is in `packages/client-protocol/src/appearance.ts`: hex colors, sanitized token colors, and bounded
styles. `ThemeSync` loads the list after connecting and registers the Reload themes action.

`selectTheme` sets one or both kinds and saves ids under `lilac-theme-palette-v1`; `selectStyle` saves
under `lilac-style-v1`. The selected installed themes are cached under `lilac-theme-cache-v1`, so the
first paint and the sign-in page use them before Core answers. A selected theme that Core no longer
serves renders as Lilac. Light, Dark, or System remains a separate preference.

`resolve-theme.ts` is the mapping table. Supplied hex colors, including alpha and transparent hex,
win. Missing roles use a related color or the built-in palette for the effective kind. Derived tints,
borders, and shadows are centralized there. The adapter maps editor, sidebar, widget, menu, button,
input, list selection, link, focus, and status roles. It does not duplicate the VS Code workbench.

Lilac uses the Orchard syntax palette in `orchard.ts`, with separate light and dark colors. Its
shared scope map covers keys, strings, literals, keywords, functions, types, and template expressions.

Ordered TextMate `tokenColors` or resolved Shiki `settings` feed both chat highlighting and Monaco.
Monaco uses a separate Shiki instance with shared grammar imports so chat tokenization cannot change
the editor theme. Only code-rendering leaves subscribe to syntax changes; UI colors update through
CSS. The workspace tree uses the same sidebar and selection variables. Monaco and the YAML language
service load on demand. Core and MCP editors use the generated configuration schemas.

Core's loader parses JSONC and follows `include` within a theme directory; path-valued `tokenColors`
(`.tmTheme`) must be converted to JSON first. Nothing fetches extensions or applies language-server
semantic tokens. Catppuccin file icons remain independent and follow the effective Light/Dark kind.

## Styles

A style is the shape a theme draws with: type scale, corner scale and control finish. Lilac's own
style is the `tokens.css` defaults; other styles ship as `style.json` in theme directories and appear
under Style for any theme that has one. `styles.ts` turns a definition into `--ui-*` variables. Text
and radius values are bounded px or rem lengths; the primary fill (`flat` or `gradient`), control
shadow (`none` or `subtle`), layering (`fill` or `hairline`) and hover (`fade` or `instant`) are named
finishes that map to fixed values. Hairline layering puts the sidebar on the canvas, makes the header
and composer solid with an edge, outlines message bubbles, and drops the accent wash and selection
bar. Every style variable has a `--ui-default-*` value in `tokens.css`; style previews set each
variable explicitly so they never inherit the applied style. Styles pair with any color theme.

The built-in theme directories credit their sources in `NOTICE.md`. Kumo pairs Cloudflare Kumo's
colors with the github-light and vesper token colors Kumo uses; Geist uses the grays, accents and code
roles published by Vercel's Geist design system. Gantry takes the ink, white and safety yellow of the
Arknights: Endfield website. Its light primary is ink with a yellow label, because components also
draw the primary color as text and yellow on white is 1.11:1.

## Nested corners

Content at a container's corner is as round as the container less the inset between them. The menu,
segment, field, block and card roles in `tokens.css` pair a radius with an inset and derive the other
side, so the pairs stay concentric under any style. A block or card whose item radius is 0 stays
square instead of rounding to its inset. Use `rounded-menu` with `p-(--ui-inset-menu)` and
`rounded-menu-item` for its rows, and likewise for the other roles. `cn` does not merge these role
classes with `rounded-*` utilities, so replace a primitive's radius class rather than adding one
beside it. To override a shared primitive's radius from a caller, pass the arbitrary form, such as
`rounded-[var(--ui-radius-card)]`, which `cn` does merge.

## Checks

The gallery uses production controls and shows semantic role pairs in Foundations. Check light and
dark, narrow layout, focus, selection, disabled, invalid, open menus, and long labels. Theme tests
exercise bundled GitHub Light/Dark syntax data, sparse palettes, transparency, and cache isolation.
The token guard checks raw UI colors and palette utilities outside theme data and the icon palette.
