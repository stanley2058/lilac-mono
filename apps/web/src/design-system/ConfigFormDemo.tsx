import { useState } from "react";
import { ConfigDraftContext, createConfigDraftStore } from "../config-ui/draft-store";
import { coreManifest } from "../config-ui/core-manifest";
import { ConfigPage } from "../components/config/ConfigPage";
import { ConfigScopeContext } from "../components/config/use-config-field";

const CONFIG_DEMO_SECTIONS: Record<string, readonly string[]> = {
  models: ["Catalog", "Rules"],
  discord: ["Replies", "Tables and math", "Aliases"],
  runs: ["Transcripts"],
  subagents: ["Permission profiles"],
  tools: ["Web"],
};

const CONFIG_DEMO_TEXT = [
  "configVersion: 3",
  "models:",
  "  catalog:",
  "    providers: { openai: enabled }",
  "  rules:",
  '    - match: "openai/gpt-5*"',
  "      reasoning: medium",
  "      options: { response_commentary: true }",
  "surface:",
  "  discord:",
  "    outputMode: preview",
  "    markdownTableRender: { style: image }",
  "entity:",
  "  users:",
  '    alice: { discord: "123456789012345678", comment: Maintainer }',
  "tools:",
  "  web:",
  "    extract: { providers: [tavily, firecrawl, exa] }",
  "agent:",
  "  transcriptRetention:",
  "    maxAge: 90d",
  "",
].join("\n");

export function ConfigFormDemo() {
  const [store] = useState(() => {
    const drafts = createConfigDraftStore();
    drafts.getState().load({ kind: "core", revision: "demo", text: CONFIG_DEMO_TEXT });
    return drafts;
  });
  const page = {
    id: "demo",
    title: "Demo",
    sections: coreManifest.pages.flatMap((candidate) =>
      candidate.sections.filter((section) =>
        CONFIG_DEMO_SECTIONS[candidate.id]?.includes(section.title),
      ),
    ),
  };
  return (
    <ConfigDraftContext value={store}>
      <ConfigScopeContext value={CONFIG_DEMO_SCOPE}>
        <div className="max-w-3xl">
          <ConfigPage page={page} yamlPage="yaml" />
        </div>
      </ConfigScopeContext>
    </ConfigDraftContext>
  );
}

const CONFIG_DEMO_SCOPE = { kind: "core", base: [], disabled: false } as const;
