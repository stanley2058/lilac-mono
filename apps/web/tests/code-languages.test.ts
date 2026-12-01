import { expect, it } from "bun:test";
import { codeLanguage, codeLanguages, searchCodeLanguages } from "../src/code-languages";

it("resolves fence aliases and keeps unknown languages", () => {
  expect(codeLanguage("ts").label).toBe("TypeScript");
  expect(codeLanguage("TEXT").id).toBeNull();
  expect(codeLanguage(null).label).toBe("Plain text");
  expect(codeLanguage("ocaml")).toEqual({ id: "ocaml", label: "ocaml", icon: "_file" });
});

it("ranks prefix matches before substring matches", () => {
  expect(searchCodeLanguages("script").map((language) => language.label)).toEqual([
    "JavaScript",
    "TypeScript",
  ]);
  expect(searchCodeLanguages("ja")[0]?.label).toBe("Java");
  expect(searchCodeLanguages("")).toHaveLength(codeLanguages.length);
});

it("lists a language outside the built-in list first", () => {
  const ocaml = codeLanguage("ocaml");
  expect(searchCodeLanguages("", ocaml)[0]).toBe(ocaml);
  expect(searchCodeLanguages("ocam", ocaml)).toEqual([ocaml]);
  expect(searchCodeLanguages("", codeLanguage("ts"))).toHaveLength(codeLanguages.length);
});

it("uses icons that exist in the sprite", async () => {
  const sprite = await Bun.file(
    new URL("../src/assets/file-icons/catppuccin.svg", import.meta.url),
  ).text();
  for (const language of codeLanguages) expect(sprite).toContain(`id="${language.icon}"`);
});
