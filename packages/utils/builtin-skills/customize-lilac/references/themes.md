# Themes

Lilac's web app lists installed themes under Settings → Appearance. Core reads them from two roots and
serves them to every browser: the built-in themes in `packages/surface-native/builtin-themes/` and operator themes in
`DATA_DIR/themes/`. A `DATA_DIR` theme replaces a built-in one with the same directory name. Lilac
itself is bundled with the web app, so `lilac` is reserved. Each browser keeps its own selection.

## Layout

One directory per theme. The directory name is the id: lowercase letters, digits and hyphens.

```
DATA_DIR/themes/<id>/
  theme.json   { "name": "Ember", "light": "light.json", "dark": "dark.json", "style": "style.json" }
  light.json   VS Code theme JSON for the light scheme
  dark.json    VS Code theme JSON for the dark scheme
  style.json   Lilac style
```

`theme.json` names any combination of `light`, `dark` and `style`, with at least one. A theme with
colors appears under Theme; a theme with a style appears under Style. Files are JSON or JSONC and sit in
the theme directory itself.

## Color files

A color file is a VS Code color theme: `colors` holds workbench colors and `tokenColors` holds TextMate
rules. An installed VS Code theme file can be copied in as it is, after these conversions:

- Copy files that `include` names into the same directory. Lilac follows `include` up to four levels and
  merges the included colors and rules first.
- Convert a `tokenColors` path to a `.tmTheme` file into an inline JSON array.

Lilac reads the workbench keys mapped in `apps/web/src/theme/resolve-theme.ts` (editor, sidebar,
widget, menu, button, input, list selection, link, focus and status colors) and derives the rest. Every
color is a hex value. Values that are not hex colors, and font styles other than italic, bold,
underline, strikethrough and none, are dropped and reported as warnings.

## Style file

A style changes shape, not color. `styleDefinitionSchema` in
`packages/client-protocol/src/appearance.ts` is the full format:

- `text`: `xs`, `sm`, `base`, `lg` font sizes, 10–24px.
- `radius`: `sm`, `md`, `lg`, `xl`, `2xl`, `3xl` corners, 0–32px. Nested corners follow automatically.
- `primaryFill`: `gradient` paints the primary button with a top-lit gradient.
- `controlShadow`: `subtle` lifts inputs and secondary buttons.
- `layering`: `hairline` puts the sidebar on the page background, separates the header and composer
  with a line, and outlines message bubbles.
- `hover`: `instant` switches hover colors without a fade.

Lengths are written as `"14px"` or `"0.5rem"`.

## Install or change a theme

1. Write the theme directory under `DATA_DIR/themes/`. Changing a theme needs write access to
   `DATA_DIR`, which restricted sessions lack.
2. Run the loader Core uses, from `/app` or the repository root:
   `bun apps/core/scripts/check-themes.ts "$DATA_DIR"`. It prints `ok` for each loaded theme,
   `warning` for dropped values and `invalid` for themes Core leaves out, and exits non-zero on any
   `invalid` line.
3. The step is complete when the new theme prints `ok` with every part you wrote (`light`, `dark`,
   `style`) and no `invalid` or `warning` line names it.
4. Ask the user to press Reload themes under Settings → Appearance, select the theme, and judge how it
   looks. The visual check is theirs.
