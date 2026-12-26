import { useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { DisplayPart } from "@stanley2058/lilac-client-protocol";
import lilacLogo from "../assets/logo.svg";
import { ActivityItem, ActivitySourceContext } from "../components/ActivityLog";
import { LinkPreviewAnchor } from "../components/LinkWithFavicon";
import { Markdown } from "../components/Markdown";
import { activityTextOptions } from "../queries";
import {
  alertExamples,
  createDemoQueryClient,
  richText,
  Section,
  Specimen,
  tableExample,
} from "./shared";

const deferredSource = {
  target: { kind: "thread" as const, threadId: "design-system" },
  turnId: "design-system",
};
const deferredOutput = [...Array(24).keys()]
  .map((line) => `SETTING_${line}=value-${line}`)
  .join("\n");
function deferredActivity(id: string): Extract<DisplayPart, { type: "data-activity" }> {
  return {
    type: "data-activity",
    id,
    data: {
      kind: "tool",
      label: "bash env | sort",
      detail: "bash env | sort",
      state: "complete",
      exitCode: 0,
      omitted: { output: deferredOutput.length },
    },
  };
}
const loadedActivity = deferredActivity("deferred-loaded");
const unavailableActivity = deferredActivity("deferred-unavailable");

export function RichContent() {
  const imageUrl = new URL("/apple-touch-icon.png", location.origin).href;
  const [queries] = useState(() => {
    const client = createDemoQueryClient();
    client.setQueryData(activityTextOptions(undefined, deferredSource, loadedActivity).queryKey, {
      detail: "bash env | sort",
      output: deferredOutput,
    });
    return client;
  });
  return (
    <QueryClientProvider client={queries}>
      <Section id="content" title="Rich content">
        <div className="ds-content min-w-0">
          <div className="flex flex-wrap gap-4 mb-4">
            <LinkPreviewAnchor
              href="https://example.com/article"
              preview={{
                title: "A quiet weekend",
                description: "A few places to explore, with time to stop along the way.",
              }}
            >
              Preview with text
            </LinkPreviewAnchor>
            <LinkPreviewAnchor
              href="https://example.com/photo"
              preview={{
                title: "A quiet weekend",
                description: "A few places to explore, with time to stop along the way.",
                image: lilacLogo,
              }}
            >
              Preview with image
            </LinkPreviewAnchor>
            <LinkPreviewAnchor href="https://example.com/unavailable" preview={{}}>
              Unavailable preview
            </LinkPreviewAnchor>
            <LinkPreviewAnchor href="https://example.com/loading" loading>
              Loading preview
            </LinkPreviewAnchor>
          </div>
          <Specimen title="Image previews">
            <LinkPreviewAnchor
              href={imageUrl}
              preview={{
                title: "Lilac app icon",
                icon: lilacLogo,
                image: imageUrl,
              }}
            >
              Lilac app icon
            </LinkPreviewAnchor>
            <ActivityItem
              part={{
                type: "data-activity",
                id: "remote-image-preview",
                data: {
                  kind: "tool",
                  label: "read",
                  state: "complete",
                  detail: `read {"path":"${imageUrl}"}`,
                  file: {
                    path: imageUrl,
                    mediaType: "image/png",
                  },
                },
              }}
            />
          </Specimen>
          <Specimen title="Activity output loaded on expand">
            <ActivitySourceContext value={deferredSource}>
              <ActivityItem part={loadedActivity} />
              <ActivityItem part={unavailableActivity} />
            </ActivitySourceContext>
          </Specimen>
          <Markdown text={richText} />
          <Specimen title="Table with Markdown and CSV copy">
            <Markdown text={tableExample} />
          </Specimen>
          <Specimen title="Table in a wrapped preview">
            <Markdown text={tableExample} wrap />
          </Specimen>
          <Specimen title="GitHub alerts">
            <Markdown text={alertExamples} />
          </Specimen>
        </div>
      </Section>
    </QueryClientProvider>
  );
}
