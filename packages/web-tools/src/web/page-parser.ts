import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import TurndownService from "turndown";
import type { PagePreprocessor, ParsedPageContent } from "./page-content";

export type PageToParse = { html: string; url: string; preprocessor: PagePreprocessor };

const turndown = new TurndownService();

export function parsePage({ html, url, preprocessor }: PageToParse): ParsedPageContent {
  const dom = new JSDOM(html, { url });

  if (preprocessor === "readability") {
    const article = new Readability(dom.window.document).parse();
    if (article) {
      return {
        url,
        title: article.title || dom.window.document.title || url,
        markdown: turndown.turndown(article.content || ""),
        text: article.textContent ?? "",
        raw: article.content ?? "",
      };
    }
  }

  const body = dom.window.document.body?.innerHTML ?? "";
  return {
    url,
    title: dom.window.document.title || url,
    markdown: turndown.turndown(body),
    text: dom.window.document.body?.textContent ?? "",
    raw: body,
  };
}
