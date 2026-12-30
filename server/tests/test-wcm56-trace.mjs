
import assert from "node:assert/strict";
import {
  WORKFLOW_STAGES,
  createWorkflowTrace
} from "../src/streaming/workflowTrace.js";

let passed = 0;

function check(name, condition) {
  assert.ok(condition, name);
  console.log(`PASS ${++passed}: ${name}`);
}

const stages = [
  "routing",
  "specialist_active",
  "awaiting_approval",
  "failover",
  "completed"
];

check(
  "All five workflow stages registered",
  stages.every(stage => WORKFLOW_STAGES.includes(stage))
);

const trace = createWorkflowTrace("specialist_active", {
  specialist: "coding",
  model: "test-model",
  threadId: "wcm56-test"
});

check("Correct stage", trace.stage === "specialist_active");
check("Specialist preserved", trace.specialist === "coding");
check("Model preserved", trace.model === "test-model");
check("Thread ID preserved", trace.threadId === "wcm56-test");
check("Valid ISO timestamp",
  !Number.isNaN(Date.parse(trace.timestamp))
);

let rejected = false;

try {
  createWorkflowTrace("invalid_stage");
} catch (error) {
  rejected = error.message === "INVALID_WORKFLOW_STAGE";
}

check("Invalid stage rejected", rejected);

check(
  "Registered stages cannot be modified",
  Object.isFrozen(WORKFLOW_STAGES)
);

console.log(`SUCCESS: ${passed}/8 WCM-56 trace tests passed`);
