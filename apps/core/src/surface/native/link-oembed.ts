import { Result } from "better-result";
import { z } from "zod";

const X_HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com"]);
const REDDIT_HOSTS = new Set(["reddit.com", "www.reddit.com", "old.reddit.com", "new.reddit.com"]);

const oembedSchema = z.object({
  title: z.string().trim().optional(),
  author_name: z.string().optional(),
  author_url: z.string().optional(),
  html: z.string().optional(),
});
type OembedReply = z.infer<typeof oembedSchema>;
type OembedPost = { title: string; descriptionHtml: string };
export type OembedSource = { endpoint: URL; post: (reply: OembedReply) => OembedPost | undefined };

function firstParagraph(html: string): string | undefined {
  const tag = html.indexOf("<p");
  const start = tag < 0 ? -1 : html.indexOf(">", tag);
  const end = start < 0 ? -1 : html.indexOf("</p>", start);
  return end < 0 ? undefined : html.slice(start + 1, end);
}

function xPost(reply: OembedReply): OembedPost | undefined {
  const text = firstParagraph(reply.html ?? "");
  if (!reply.author_name || text === undefined) return undefined;
  const handle = reply.author_url?.split("/").at(-1);
  return {
    title: handle ? `${reply.author_name} (@${handle}) on X` : `${reply.author_name} on X`,
    descriptionHtml: text
      .replace(/<br ?\/?>/gu, " ")
      .replace(/<[^<>]*>/gu, "")
      .replace(/pic\.(?:twitter|x)\.com\/\w+$/u, ""),
  };
}

function redditPost(reply: OembedReply): OembedPost | undefined {
  if (!reply.title) return undefined;
  return {
    title: reply.title,
    descriptionHtml: reply.author_name ? Bun.escapeHTML(`Posted by u/${reply.author_name}`) : "",
  };
}

function xSource(url: URL): OembedSource | undefined {
  const id = url.pathname.match(/^\/(?:\w+|i\/web)\/status\/(\d+)(?=\/|$)/u)?.[1];
  if (!id) return undefined;
  const endpoint = new URL("https://publish.x.com/oembed?omit_script=1");
  endpoint.searchParams.set("url", `https://x.com/i/status/${id}`);
  return { endpoint, post: xPost };
}

function redditSource(url: URL): OembedSource | undefined {
  const id = url.pathname.match(/^(?:\/(?:r|user)\/[\w-]+)?\/comments\/(\w+)(?=\/|$)/u)?.[1];
  if (!id) return undefined;
  const endpoint = new URL("https://www.reddit.com/oembed");
  // Reddit accepts any subreddit name here, but refuses a link that has none.
  endpoint.searchParams.set("url", `https://www.reddit.com/r/all/comments/${id}`);
  return { endpoint, post: redditPost };
}

/** X and Reddit serve page metadata only to known crawlers, but answer oEmbed requests from anyone. */
export function oembedSource(url: URL): OembedSource | undefined {
  if (X_HOSTS.has(url.host)) return xSource(url);
  if (REDDIT_HOSTS.has(url.host)) return redditSource(url);
  return undefined;
}

function decodeOembedReply(body: string): OembedReply | undefined {
  const json = Result.try({
    try: (): unknown => JSON.parse(body),
    catch: () => undefined,
  }).match({ ok: (value) => value, err: () => undefined });
  return oembedSchema.safeParse(json).data;
}

/** Writes the reply as a page, so that the preview parser reads it like any other. */
export function oembedPage(source: OembedSource, body: string): string | undefined {
  const reply = decodeOembedReply(body);
  const post = reply && source.post(reply);
  if (!post) return undefined;
  // The description is already HTML text: escaping it again would show its entities to the reader.
  const description = post.descriptionHtml.replaceAll('"', "&quot;");
  return `<title>${Bun.escapeHTML(post.title)}</title><meta name="description" content="${description}">`;
}
