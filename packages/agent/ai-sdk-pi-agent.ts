import type { LanguageModel, ToolSet, Experimental_DownloadFunction as DownloadFunction } from "ai";
import type { ModelReasoningEffort } from "@stanley2058/lilac-utils/core-config/types";
import { AgentExecutor } from "./agent-executor";
import { AiSdkAgentAdapter } from "./adapters/ai-sdk/adapter";
import type { AiSdkPiAgentOptions, AiSdkPiAgentState } from "./adapters/ai-sdk/support";
import type { JSONObject } from "./agent-runtime-support";
export * from "./agent-runtime-support";
export * from "./adapters/ai-sdk/support";
export type { ExternalToolExecutionOutcome, StepToolSnapshot } from "./agent-tool-host";
export type {
  NormalizeSettledToolResultOutputsFn,
  NormalizeToolResultOutputFn,
  SettledToolResultOutputEntry,
  ToolResultOutput,
} from "./atomic-tool-execution";

export class AiSdkPiAgent<TOOLS extends ToolSet = ToolSet> extends AgentExecutor<TOOLS> {
  private model: LanguageModel;
  private download: DownloadFunction | undefined;
  declare readonly state: AiSdkPiAgentState<TOOLS>;
  constructor(options: AiSdkPiAgentOptions<TOOLS>) {
    const { adapterFactory = (settings) => new AiSdkAgentAdapter(settings), ...initialOptions } =
      options;
    super({
      ...options,
      adapter: {
        createExecution: (context) =>
          adapterFactory({
            ...initialOptions,
            model: this.model,
            modelSpecifier: this.state.modelSpecifier,
            system: this.state.system,
            tools: this.state.tools,
            messages: this.state.messages,
            providerOptions: this.state.providerOptions,
            reasoning: this.state.reasoning,
            experimentalDownload: this.download,
          }).createExecution(context),
      },
    });
    this.model = options.model;
    this.download = options.experimentalDownload;
    Object.defineProperty(this.state, "model", {
      enumerable: true,
      get: () => this.model,
      set: (model: LanguageModel) => {
        this.model = model;
        this.requestAdapterRebind();
      },
    });
  }
  setModel(
    model: LanguageModel,
    providerOptions?: { [x: string]: JSONObject },
    modelSpecifier?: string,
    reasoning?: ModelReasoningEffort,
  ): void {
    this.model = model;
    this.requestAdapterRebind();
    this.state.modelSpecifier = modelSpecifier;
    this.state.providerOptions = providerOptions;
    this.state.reasoning = reasoning;
  }
  setExperimentalDownload(download: DownloadFunction | undefined): void {
    this.download = download;
    this.requestAdapterRebind();
  }
}
