import { describe, expect, it } from "bun:test";
import type { ModelMessage } from "ai";

import {
  advanceHistoryProviderState,
  canonicalJsonStringify,
  classifyHistoryProviderFamily,
  hashCanonicalMessagesV1,
  hashExecutionScopeV1,
  prepareContextHandoff,
  type ExecutionScopeHashInputV1,
} from "../session-continuation";

describe("session continuation provider contracts", () => {
  it("classifies only the resolved exact provider type", () => {
    expect(classifyHistoryProviderFamily({ type: "claude-code" })).toBe("claude-code");
    expect(classifyHistoryProviderFamily({ type: "anthropic" })).toBe("ai-sdk");
    expect(classifyHistoryProviderFamily({ type: "CLAUDE-CODE" })).toBe("ai-sdk");
    const misleadingDescriptor = {
      type: "openai-compatible",
      id: "claude-code",
      model: "claude-code/claude-sonnet-4-6",
    };
    expect(classifyHistoryProviderFamily(misleadingDescriptor)).toBe("ai-sdk");
  });

  it("advances pure and mixed-family state monotonically", () => {
    const first = advanceHistoryProviderState("empty-history", "ai-sdk");
    const same = advanceHistoryProviderState(first, "ai-sdk");
    const crossed = advanceHistoryProviderState(same, "claude-code");
    expect(first).toEqual({ lastFamily: "ai-sdk", containsCrossFamilyTurns: false });
    expect(same).toEqual({ lastFamily: "ai-sdk", containsCrossFamilyTurns: false });
    expect(crossed).toEqual({ lastFamily: "claude-code", containsCrossFamilyTurns: true });
    expect(advanceHistoryProviderState(crossed, "ai-sdk")).toEqual({
      lastFamily: "ai-sdk",
      containsCrossFamilyTurns: true,
    });
    expect(advanceHistoryProviderState("unknown-populated-history", "claude-code")).toEqual({
      lastFamily: "claude-code",
      containsCrossFamilyTurns: true,
    });
  });
});

describe("canonical JSON", () => {
  it("sorts nested objects and preserves repeated values outside the current path", () => {
    const shared = { b: [null, true, false, -0], a: "text" };
    expect(canonicalJsonStringify([shared, { nested: shared }])).toBe(
      '[{"a":"text","b":[null,true,false,0]},{"nested":{"a":"text","b":[null,true,false,0]}}]',
    );
  });

  it("reads each property in input order before sorting keys and keeps JSON index ordering", () => {
    const seen: string[] = [];
    const value = {
      get z() {
        seen.push("z");
        return { "10": "ten", "2": "two", "01": "one" };
      },
      get a() {
        seen.push("a");
        return { ["__proto__"]: null };
      },
    };
    expect(canonicalJsonStringify(value)).toBe(
      '{"a":{"__proto__":null},"z":{"2":"two","10":"ten","01":"one"}}',
    );
    expect(seen).toEqual(["z", "a"]);
  });

  it("rejects cycles, non-plain objects and invalid primitives inside containers", () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const value of [
      cycle,
      new Date(0),
      { toJSON: () => 0 },
      undefined,
      Infinity,
      -Infinity,
      NaN,
      1n,
      Symbol("x"),
      () => {},
    ]) {
      expect(() => canonicalJsonStringify({ items: [value] })).toThrow(TypeError);
    }
  });
});

describe("canonical head hash v1", () => {
  const fixture = (): ModelMessage[] => [
    { role: "system", content: "policy", providerOptions: { x: { cache: "drop" } } },
    {
      role: "user",
      content: [
        { type: "text", text: "hello", providerOptions: { x: { debug: true } } },
        {
          type: "file",
          data: new Uint8Array([1, 2, 3]),
          mediaType: "image/png",
          filename: "plot.png",
          providerOptions: { x: { id: "drop" } },
        },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "secret", providerOptions: { x: { signature: "drop" } } },
        { type: "text", text: "checking" },
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "read_file",
          input: { z: 1, a: { b: 2 } },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "read_file",
          output: { type: "error-json", value: { z: 2, a: 1 } },
        },
        { type: "custom", kind: "openai.compaction", providerOptions: { x: { raw: "drop" } } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-2",
          toolName: "bash",
          output: { type: "execution-denied", reason: "blocked" },
        },
      ],
    },
  ];

  it("matches the literal canonical serialization and hash fixture", () => {
    const result = hashCanonicalMessagesV1(fixture());
    expect(result.serialized).toBe(
      '{"messages":[{"content":[{"text":"policy","type":"text"}],"role":"system"},{"content":[{"text":"hello","type":"text"},{"filename":"plot.png","identity":{"algorithm":"sha256","digest":"039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81","kind":"content"},"mediaType":"image/png","type":"file"}],"role":"user"},{"content":[{"text":"checking","type":"text"},{"input":{"entries":[{"key":"a","value":{"entries":[{"key":"b","value":{"type":"number","value":2}}],"type":"object"}},{"key":"z","value":{"type":"number","value":1}}],"type":"object"},"providerExecuted":true,"toolCallId":"call-1","toolName":"read_file","type":"tool-call"},{"outcome":"error","output":{"entries":[{"key":"a","value":{"type":"number","value":1}},{"key":"z","value":{"type":"number","value":2}}],"type":"object"},"providerExecuted":false,"toolCallId":"call-1","toolName":"read_file","type":"tool-result"}],"role":"assistant"},{"content":[{"outcome":"denied","output":{"type":"string","value":"blocked"},"providerExecuted":false,"toolCallId":"call-2","toolName":"bash","type":"tool-result"}],"role":"tool"}],"version":1}',
    );
    expect(result.hash).toBe("2fb314c246f6996e4783647edef2a9ff5110bd0406f4b9ec76a9f9c5424b5d25");
  });

  it("is invariant to object key order and decorations, but sensitive to semantics", () => {
    const left: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c",
            toolName: "run",
            input: { b: 2, a: 1 },
            providerOptions: { test: { cache: "left" } },
          },
        ],
      },
    ];
    const right: ModelMessage[] = [
      {
        role: "assistant",
        providerOptions: { test: { requestId: "ignored" } },
        content: [
          {
            type: "reasoning",
            text: "ignored",
          },
          {
            type: "tool-call",
            toolCallId: "c",
            toolName: "run",
            input: { a: 1, b: 2 },
          },
        ],
      },
    ];
    expect(hashCanonicalMessagesV1(left).hash).toBe(hashCanonicalMessagesV1(right).hash);
    right[0] = {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c", toolName: "run", input: { a: 2, b: 2 } }],
    };
    expect(hashCanonicalMessagesV1(left).hash).not.toBe(hashCanonicalMessagesV1(right).hash);

    const png: ModelMessage[] = [
      {
        role: "user",
        content: [{ type: "file", data: "YWJj", mediaType: "image/png", filename: "a" }],
      },
    ];
    const jpeg: ModelMessage[] = [
      {
        role: "user",
        content: [{ type: "file", data: "YWJj", mediaType: "image/jpeg", filename: "a" }],
      },
    ];
    expect(hashCanonicalMessagesV1(png).hash).not.toBe(hashCanonicalMessagesV1(jpeg).hash);
    expect(hashCanonicalMessagesV1(png).hash).not.toBe(
      hashCanonicalMessagesV1([
        {
          role: "user",
          content: [{ type: "file", data: "ZGVm", mediaType: "image/png", filename: "a" }],
        },
      ]).hash,
    );
    expect(hashCanonicalMessagesV1(png).projection).toEqual(
      hashCanonicalMessagesV1([
        {
          role: "user",
          content: [
            {
              type: "file",
              data: new Uint8Array([97, 98, 99]),
              mediaType: "image/png",
              filename: "a",
            },
          ],
        },
      ]).projection,
    );
    expect(hashCanonicalMessagesV1(png).hash).not.toBe(
      hashCanonicalMessagesV1([
        {
          role: "user",
          content: [{ type: "file", data: "YWJj", mediaType: "image/png", filename: "b" }],
        },
      ]).hash,
    );
  });

  it("includes approval identity and prevents swapped approval attribution collisions", () => {
    const assistant: ModelMessage = {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "x", toolName: "one", input: {} },
        { type: "tool-call", toolCallId: "y", toolName: "two", input: {} },
        { type: "tool-approval-request", approvalId: "approval-x", toolCallId: "x" },
        { type: "tool-approval-request", approvalId: "approval-y", toolCallId: "y" },
      ],
    };
    const left: ModelMessage[] = [
      assistant,
      {
        role: "tool",
        content: [
          { type: "tool-approval-response", approvalId: "approval-x", approved: true },
          { type: "tool-approval-response", approvalId: "approval-y", approved: false },
        ],
      },
    ];
    const right: ModelMessage[] = [
      assistant,
      {
        role: "tool",
        content: [
          { type: "tool-approval-response", approvalId: "approval-y", approved: true },
          { type: "tool-approval-response", approvalId: "approval-x", approved: false },
        ],
      },
    ];
    const leftResult = hashCanonicalMessagesV1(left);
    expect(leftResult.hash).not.toBe(hashCanonicalMessagesV1(right).hash);
    expect(leftResult.serialized).toContain('"approvalId":"approval-x"');
    expect(leftResult.serialized).toContain('"approvalId":"approval-y"');
  });

  it("keeps provider references distinct from raw file content", () => {
    const providerReference = { openai: "file-1" };
    const referenceMessage: ModelMessage[] = [
      {
        role: "user",
        content: [{ type: "file", data: providerReference, mediaType: "application/pdf" }],
      },
    ];
    const rawContentMessage: ModelMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "file",
            data: Buffer.from(JSON.stringify(providerReference)).toString("base64"),
            mediaType: "application/pdf",
          },
        ],
      },
    ];

    const reference = hashCanonicalMessagesV1(referenceMessage);
    expect(reference.hash).not.toBe(hashCanonicalMessagesV1(rawContentMessage).hash);
    expect(reference.serialized).toContain('"kind":"reference"');
  });

  it("keeps tool-result file IDs distinct from inline file data", () => {
    const resultWith = (
      item:
        | { readonly type: "file-id"; readonly fileId: string; readonly mediaType: string }
        | { readonly type: "file-data"; readonly data: string; readonly mediaType: string },
    ): ModelMessage[] => [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "file",
            toolName: "read_file",
            output: { type: "content", value: [item] },
          },
        ],
      },
    ];
    const fileId = hashCanonicalMessagesV1(
      resultWith({ type: "file-id", fileId: "YWJj", mediaType: "application/pdf" }),
    );
    const fileData = hashCanonicalMessagesV1(
      resultWith({ type: "file-data", data: "YWJj", mediaType: "application/pdf" }),
    );

    expect(fileId.hash).not.toBe(fileData.hash);
    expect(fileId.serialized).toContain('"value":"reference"');
    expect(fileData.serialized).toContain('"value":"content"');
  });

  it("hashes repeated references by JSON value and cannot collide with literal marker objects", () => {
    const shared = { value: 1 };
    const aliased: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call",
            toolName: "run",
            input: { a: shared, b: shared },
          },
        ],
      },
    ];
    const persistedShape: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call",
            toolName: "run",
            input: { a: { value: 1 }, b: { value: 1 } },
          },
        ],
      },
    ];
    const literalMarker: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call",
            toolName: "run",
            input: { a: { value: 1 }, b: { $ref: "$.a" } },
          },
        ],
      },
    ];
    expect(hashCanonicalMessagesV1(aliased).hash).toBe(
      hashCanonicalMessagesV1(persistedShape).hash,
    );
    expect(hashCanonicalMessagesV1(aliased).hash).not.toBe(
      hashCanonicalMessagesV1(literalMarker).hash,
    );

    const specialKey: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call",
            toolName: "run",
            input: Object.fromEntries([["__proto__", { value: 1 }]]),
          },
        ],
      },
    ];
    expect(hashCanonicalMessagesV1(specialKey).hash).not.toBe(
      hashCanonicalMessagesV1([
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call", toolName: "run", input: {} }],
        },
      ]).hash,
    );
    expect(hashCanonicalMessagesV1(specialKey).serialized).toContain('"key":"__proto__"');
  });

  it("fails closed for non-JSON canonical tool values", () => {
    const invalid: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call",
            toolName: "run",
            input: { invalid: undefined },
          },
        ],
      },
    ];
    expect(() => hashCanonicalMessagesV1(invalid)).toThrow();
  });
});

describe("execution scope hash v1", () => {
  const scope: ExecutionScopeHashInputV1 = {
    canonicalCwd: "/srv/lilac/project",
    providerIdentity: "provider:claude-local",
    nativeStorageNamespaceIdentity: "home:/srv/lilac/.claude",
    nativeExecutableConfigIdentity: "claude:/usr/bin/claude:config-v2",
    profile: "coding",
    safetyMode: "confirm-writes",
    effectiveAuthorityFingerprint: "auth:abc123",
    systemPolicyFingerprint: "policy:def456",
    effectiveToolMcpAuthorityFingerprint: "tools:789abc",
  };

  it("matches the literal scope serialization and hash fixture", () => {
    const result = hashExecutionScopeV1(scope);
    expect(result.serialized).toBe(
      '{"scope":{"canonicalCwd":"/srv/lilac/project","effectiveAuthorityFingerprint":"auth:abc123","effectiveToolMcpAuthorityFingerprint":"tools:789abc","nativeExecutableConfigIdentity":"claude:/usr/bin/claude:config-v2","nativeStorageNamespaceIdentity":"home:/srv/lilac/.claude","profile":"coding","providerIdentity":"provider:claude-local","safetyMode":"confirm-writes","systemPolicyFingerprint":"policy:def456"},"version":1}',
    );
    expect(result.hash).toBe("f01802ed31f8e0b4044b09bea7910078209f1a922dc8c143eb72abbf45b0bb4f");
    expect(hashExecutionScopeV1({ ...scope, profile: "review" }).hash).not.toBe(result.hash);
  });
});

describe("portable context handoff", () => {
  it("bounds old facts, omits reasoning, and never emits executable tools", () => {
    const history: ModelMessage[] = [
      { role: "user", content: "old context ".repeat(100) },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private reasoning" },
          { type: "tool-call", toolCallId: "old", toolName: "read", input: { path: "a" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "old",
            toolName: "read",
            output: { type: "text", value: "read result" },
          },
        ],
      },
    ];
    const before = structuredClone(history);
    const handoff = prepareContextHandoff(history);
    expect(handoff).toHaveLength(1);
    expect(handoff[0]?.role).toBe("user");
    const text = handoff[0]?.content;
    expect(typeof text).toBe("string");
    expect(text).toContain("[Conversation handoff]");
    expect(text).toContain("Tool read:");
    expect(text).toContain("read result");
    expect(text).not.toContain("private reasoning");
    expect(text).not.toContain("old context ".repeat(100));
    expect(history).toEqual(before);
  });
});
