import { z } from "zod";

// Installable appearance: color themes in VS Code theme form and Lilac styles. Every value that can
// reach CSS is a hex color, a bounded length, or a named finish, so a theme file cannot inject
// declarations into the page or into highlighted code.

export const themeHexColorSchema = z
  .string()
  .regex(/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i, "expected a hex color such as #1e1e2e");
export const themeIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "expected lowercase letters, digits and hyphens");

const colorKeySchema = z.string().regex(/^[A-Za-z0-9.\-]{1,128}$/);
const scopeSchema = z
  .string()
  .max(8192)
  .regex(/^[^\p{Cc}]*$/u);
export const themeTokenColorSchema = z.strictObject({
  name: z.string().max(256).optional(),
  scope: z.union([scopeSchema, z.array(scopeSchema).max(256)]).optional(),
  settings: z.strictObject({
    foreground: themeHexColorSchema.optional(),
    background: themeHexColorSchema.optional(),
    fontStyle: z
      .string()
      .regex(/^\s*(?:(?:italic|bold|underline|strikethrough|none)\s*)*$/)
      .optional(),
  }),
});
export const themeColorsSchema = z
  .record(colorKeySchema, themeHexColorSchema)
  .refine((colors) => Object.keys(colors).length <= 2048, "too many colors");
/** One color scheme of a theme: VS Code workbench colors plus TextMate token colors. */
export const themeVariantSchema = z.strictObject({
  colors: themeColorsSchema,
  tokenColors: z.array(themeTokenColorSchema).max(4096).optional(),
});

function boundedLength(minPx: number, maxPx: number) {
  return z
    .string()
    .regex(/^\d+(?:\.\d+)?(?:px|rem)$/)
    .refine((value) => {
      const px = value.endsWith("rem") ? Number.parseFloat(value) * 16 : Number.parseFloat(value);
      return px >= minPx && px <= maxPx;
    }, `expected a px or rem length from ${minPx}px to ${maxPx}px`);
}
const textLength = boundedLength(10, 24);
const radiusLength = boundedLength(0, 32);

/** A Lilac style: type scale, corner scale and control finish. */
export const styleDefinitionSchema = z.strictObject({
  text: z
    .strictObject({ xs: textLength, sm: textLength, base: textLength, lg: textLength })
    .partial()
    .optional(),
  radius: z
    .strictObject({
      sm: radiusLength,
      md: radiusLength,
      lg: radiusLength,
      xl: radiusLength,
      "2xl": radiusLength,
      "3xl": radiusLength,
    })
    .partial()
    .optional(),
  primaryFill: z.enum(["flat", "gradient"]).optional(),
  controlShadow: z.enum(["none", "subtle"]).optional(),
  layering: z.enum(["fill", "hairline"]).optional(),
  hover: z.enum(["fade", "instant"]).optional(),
});
export type StyleDefinition = z.infer<typeof styleDefinitionSchema>;

/** An installed theme: either color scheme, a style, or any combination of them. */
export const themeEntrySchema = z
  .strictObject({
    id: themeIdSchema,
    name: z.string().min(1).max(64),
    light: themeVariantSchema.optional(),
    dark: themeVariantSchema.optional(),
    style: styleDefinitionSchema.optional(),
  })
  .refine((entry) => entry.light || entry.dark || entry.style, "a theme needs colors or a style");
export const MAX_INSTALLED_THEMES = 128;
export const themeCatalogSchema = z.strictObject({
  themes: z.array(themeEntrySchema).max(MAX_INSTALLED_THEMES),
});
export type ThemeVariant = z.infer<typeof themeVariantSchema>;
export type ThemeEntry = z.infer<typeof themeEntrySchema>;
export type ThemeCatalog = z.infer<typeof themeCatalogSchema>;
