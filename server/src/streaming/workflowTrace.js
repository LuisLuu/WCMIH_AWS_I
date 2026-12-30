
export const WORKFLOW_STAGES = Object.freeze([
  "routing",
  "specialist_active",
  "awaiting_approval",
  "failover",
  "completed"
]);

export function createWorkflowTrace(
  stage,
  { specialist = null, model = null, threadId = null } = {}
) {
  if (!WORKFLOW_STAGES.includes(stage)) {
    throw new Error("INVALID_WORKFLOW_STAGE");
  }

  return {
    stage,
    timestamp: new Date().toISOString(),
    specialist,
    model,
    threadId
  };
}
