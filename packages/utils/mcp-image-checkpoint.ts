export type McpImageCheckpointReference = {
  toolCallId: string;
  outputIndex: number;
  localPath: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
  filename?: string;
};
