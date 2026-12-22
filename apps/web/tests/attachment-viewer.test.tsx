import { fullImageUrl, localImagePreview, thumbnailImageUrl } from "../src/attachment-image";
import { RightPanelTabs } from "../src/components/FileViewer";
import { describe, expect, test } from "bun:test";
import { defaultPanelTabs } from "../src/panel-store";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AttachmentPreviewBody,
  ReadyAttachment,
  attachmentKind,
  isMarkdownAttachment,
  isWithinContainedImage,
} from "../src/components/ResourcePreview";

describe("attachment viewer", () => {
  test("HEIC previews use the full JPEG while downloads keep the original URL", () => {
    const href = `/api/resources/${crypto.randomUUID()}`;
    expect(attachmentKind("application/octet-stream", "photo.HEIC", href)).toBe("image");
    expect(attachmentKind("", "photo.heif", href)).toBe("image");
    expect(
      localImagePreview(new File(["photo"], "photo.heic", { type: "image/heic" })),
    ).toBeUndefined();
    const html = renderToStaticMarkup(
      <AttachmentPreviewBody name="photo" mediaType="image/heif" href={href} kind="image" />,
    );
    expect(html).toContain(`src="${href}/display?size=full"`);
    expect(html).toContain(`href="${href}"`);
    const png = renderToStaticMarkup(
      <AttachmentPreviewBody name="photo.png" mediaType="image/png" href={href} kind="image" />,
    );
    expect(png).toContain(`src="${href}"`);
  });

  test("an image requests a thumbnail only when its caller already shows one", () => {
    const href = "/api/resources/photo";
    const sources = (thumbnailSrc?: string) =>
      [
        ...renderToStaticMarkup(
          <AttachmentPreviewBody
            name="photo.png"
            mediaType="image/png"
            href={href}
            thumbnailSrc={thumbnailSrc}
            kind="image"
          />,
        ).matchAll(/<img[^>]* src="([^"]+)"/gu),
      ].map((match) => match[1]);
    expect(sources()).toEqual([href]);
    expect(sources(thumbnailImageUrl(href, "image/gif"))).toEqual([href]);
    expect(sources(thumbnailImageUrl(href, "image/png"))).toEqual([`${href}/display`, href]);
  });

  test("external HEIC files with generic metadata keep the attachment reference copy path", () => {
    for (const id of ["xf_file", "xo_file", "xu_file", "r1_file"]) {
      const href = `/api/resources/${id}`;
      expect(attachmentKind("application/octet-stream", "photo.heic", href)).toBe("text");
      expect(fullImageUrl(href, "application/octet-stream", "photo.heic")).toBeUndefined();
      expect(fullImageUrl(href, "image/heic", "photo.heic")).toBe(href);
    }
  });

  test("PDF filenames remain previewable when upload metadata has no specific media type", () => {
    expect(attachmentKind("", "notes.pdf")).toBe("pdf");
    expect(attachmentKind("application/octet-stream", "NOTES.PDF")).toBe("pdf");
    expect(attachmentKind("application/octet-stream", "archive.bin")).toBe("text");
    expect(attachmentKind("image/png", "notes.pdf")).toBe("image");
  });
  test("Markdown and MDX have raw/rendered controls without executing MDX", () => {
    for (const name of ["notes.md", "README.MARKDOWN", "demo.mdx"])
      expect(isMarkdownAttachment(name)).toBe(true);
    expect(isMarkdownAttachment("notes.md.txt")).toBe(false);
    const html = renderToStaticMarkup(
      <AttachmentPreviewBody
        name="demo.mdx"
        href="/api/resources/md"
        kind="text"
        text={{
          status: "ready",
          text: "# Heading\n<script>window.secret = 1</script>\n<Component />",
          truncated: true,
        }}
      />,
    );
    expect(html).toContain('aria-label="Preview Markdown"');
    expect(html).toContain('aria-label="Word wrap"');
    expect(html).toContain("Showing the first 64 KB");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<Component");
  });
});

test("image hit testing excludes object-fit letterboxing and respects zoomed bounds", () => {
  const bounds = { left: 10, top: 20, width: 400, height: 400 };
  expect(isWithinContainedImage({ x: 210, y: 30 }, bounds, { width: 800, height: 400 })).toBe(
    false,
  );
  expect(isWithinContainedImage({ x: 210, y: 220 }, bounds, { width: 800, height: 400 })).toBe(
    true,
  );
  expect(isWithinContainedImage({ x: 20, y: 220 }, bounds, { width: 400, height: 800 })).toBe(
    false,
  );
  expect(isWithinContainedImage({ x: 210, y: 220 }, bounds, { width: 400, height: 800 })).toBe(
    true,
  );
  expect(isWithinContainedImage({ x: 210, y: 220 }, bounds, { width: 0, height: 0 })).toBe(false);
  expect(
    isWithinContainedImage(
      { x: 210, y: 220 },
      { left: -100, top: -100, width: 800, height: 800 },
      { width: 800, height: 400 },
    ),
  ).toBe(true);
});

test("saved file tabs defer their bodies until the panel and tab become active", () => {
  const tabs = {
    items: [
      { id: "agents", type: "agents" as const },
      {
        id: "file",
        type: "file" as const,
        target: { type: "path" as const, path: "/a.md", name: "a.md" },
      },
    ],
    activeId: "agents",
  };
  for (const visible of [true, false]) {
    const html = renderToStaticMarkup(
      <RightPanelTabs
        tabs={tabs}
        visible={visible}
        onFocus={() => {}}
        onClose={() => {}}
        onAgents={() => {}}
        renderTab={(tab) => <div>{`body:${tab.id}`}</div>}
      />,
    );
    expect(html.includes("body:agents")).toBe(visible);
    expect(html).not.toContain("body:file");
  }
});

test("unavailable retained images render a placeholder without requesting image bytes", () => {
  const html = renderToStaticMarkup(
    <ReadyAttachment
      data={{
        resourceId: "expired",
        name: "image.png",
        mediaType: "image/png",
        size: 100,
        state: "failed",
        error: "File unavailable",
      }}
      href="/api/resources/expired"
    />,
  );
  expect(html).toContain("Image unavailable");
  expect(html).not.toContain("<img");
});

test("a conversation with no opened tabs starts on the panel's empty state", () => {
  const html = renderToStaticMarkup(
    <RightPanelTabs
      tabs={defaultPanelTabs}
      onFocus={() => {}}
      onClose={() => {}}
      onAgents={() => {}}
      onFiles={() => {}}
      renderTab={() => null}
    />,
  );
  expect(html).toContain("Open a tab");
  expect(html).not.toContain('role="tab"');
});
