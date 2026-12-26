import type { DisplayMessage } from "@stanley2058/lilac-client-protocol";
import logo from "../assets/logo.svg";
import { toolActivities } from "../generated/tool-activities";
import { now } from "./shared";

export const identities = {
  viewerId: "alex",
  agent: { displayName: "Lilac", avatarUrl: logo },
  users: new Map([
    ["alex", { displayName: "Alex Chen" }],
    ["morgan", { displayName: "Morgan Lee" }],
  ]),
};
export const messageFixtures: DisplayMessage[] = [
  {
    id: "gallery-user",
    role: "user",
    metadata: { authorId: "alex", createdAt: now - 60_000 },
    parts: [
      {
        type: "text",
        text: "Can you help me plan a quiet weekend? Somewhere with good coffee and a bookstore.",
      },
    ],
  },
  {
    id: "gallery-participant",
    role: "user",
    metadata: { authorId: "morgan", createdAt: now - 30_000 },
    parts: [{ type: "text", text: "The riverside sounds good. I'll bring a book to swap." }],
  },
  {
    id: "gallery-user-attachment",
    role: "user",
    metadata: { authorId: "alex", createdAt: now - 15_000 },
    parts: [
      {
        type: "text",
        text: "Use [lilac.svg](/api/resources/gallery-shared-image) for the cover. Keep the plan short enough to share.",
      },
      {
        type: "data-resource",
        id: "gallery-shared-image",
        data: {
          resourceId: "gallery-shared-image",
          name: "lilac.svg",
          mediaType: "image/svg+xml",
          size: 2400,
          state: "ready",
        },
      },
      {
        type: "data-resource",
        id: "gallery-cover-image",
        data: {
          resourceId: "gallery-cover-image",
          name: "cover-option.svg",
          mediaType: "image/svg+xml",
          size: 2400,
          state: "ready",
        },
      },
      {
        type: "data-resource",
        id: "gallery-detail-image",
        data: {
          resourceId: "gallery-detail-image",
          name: "detail.svg",
          mediaType: "image/svg+xml",
          size: 2400,
          state: "ready",
        },
      },
      {
        type: "data-resource",
        id: "gallery-shared-pdf",
        data: {
          resourceId: "gallery-shared-pdf",
          name: "Weekend_travel_itinerary_and_reservations_2026.pdf",
          mediaType: "application/pdf",
          size: 728,
          state: "ready",
        },
      },
    ],
  },
  {
    id: "gallery-long-user",
    role: "user",
    metadata: { authorId: "alex", createdAt: now - 10_000 },
    parts: [
      {
        type: "text",
        text: Array.from(
          { length: 14 },
          () =>
            `Leave room for a riverside walk, a bookstore visit, and an unhurried coffee. Keep the afternoon flexible so everyone can choose their own pace.`,
        ).join("\n\n"),
      },
    ],
  },
  {
    id: "gallery-agent",
    role: "assistant",
    metadata: { authorId: "lilac", createdAt: now },
    parts: [
      {
        type: "text",
        text: "Start with the riverside walk, then stop at **Chapter House** for coffee. The bookstore next door stays open until six.\n\nLeave the afternoon free. You won't need reservations.\n\nSave `weekend.md` and check [the itinerary](/tmp/weekend.md) or [meeting-room](/?ref=discord:meeting-room&message=demo).",
      },
    ],
  },
  {
    id: "gallery-work",
    role: "assistant",
    metadata: { createdAt: now },
    parts: [
      {
        type: "data-activity",
        id: "gallery-think",
        data: {
          kind: "thinking",
          label: "Thinking",
          state: "complete",
          detail: "Comparing opening hours and walking distances.",
          durationMs: 2100,
        },
      },
      { type: "data-activity", id: "gallery-search", data: toolActivities.nearby.settled },
      {
        type: "data-activity",
        id: "gallery-cli-search",
        data: {
          kind: "tool",
          label: 'bash tools search "Kyoto bookstore opening hours"',
          state: "complete",
        },
      },
      {
        type: "data-activity",
        id: "gallery-cli-fetch",
        data: {
          kind: "tool",
          label: "bash tools fetch 'https://example.com/bookstore'",
          state: "complete",
        },
      },
      {
        type: "text",
        text: "The café opens earlier than the bookstore, so that order works well.",
      },
    ],
  },
  {
    id: "gallery-files",
    role: "assistant",
    parts: [
      {
        type: "data-resource",
        id: "gallery-logo",
        data: {
          resourceId: "gallery-logo",
          name: "lilac.svg",
          mediaType: "image/svg+xml",
          size: 2400,
          state: "ready",
        },
      },
      {
        type: "data-resource",
        id: "gallery-upload",
        data: {
          resourceId: "gallery-upload",
          name: "weekend-notes.txt",
          mediaType: "text/plain",
          size: 48000,
          state: "pending",
          progress: 0.6,
        },
      },
      {
        type: "data-resource",
        id: "gallery-failed",
        data: {
          resourceId: "gallery-failed",
          name: "map.pdf",
          mediaType: "application/pdf",
          size: 340000,
          state: "failed",
          error: "Upload interrupted",
        },
      },
    ],
  },
];
