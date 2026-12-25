import { normalizeWorkflowResourcePolicyResult } from "../src/workflow-domain";

export function normalizeWorkflowResourcePolicy(input: unknown) {
  return normalizeWorkflowResourcePolicyResult(input).unwrap();
}
