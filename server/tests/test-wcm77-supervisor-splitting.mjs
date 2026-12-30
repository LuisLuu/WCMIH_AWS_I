import "dotenv/config";
import assert from "node:assert/strict";

import {
  escalationSchema,
  subtaskSchema,
  routeIntent
} from "../src/agents/supervisor.js";
import { LIVE_PROVIDER_MODELS } from "../src/config/models.js";

let passed = 0;

async function test(name, fn) {
  await fn();
  console.log(`PASS ${++passed}: ${name}`);
}

function mockModel({ structured, repaired }) {
  return {
    withStructuredOutput() {
      return {
        async invoke() {
          return structured;
        }
      };
    },
    async invoke() {
      return {
        content: typeof repaired === "string" ? repaired : JSON.stringify(repaired)
      };
    }
  };
}

await test("Legacy 4-key payload still passes escalationSchema.safeParse", async () => {
  const result = escalationSchema.safeParse({
    mode: "ESCALATE",
    targetModel: "premium",
    specialist: "database",
    steps: ["Design schema"]
  });

  assert.equal(result.success, true);
  assert.equal(result.data.rationale, undefined);
  assert.equal(result.data.subtasks, undefined);
});

await test("Unknown keys still fail strict escalationSchema and subtaskSchema", async () => {
  const badEscalation = escalationSchema.safeParse({
    mode: "DIRECT",
    targetModel: "free",
    specialist: "general",
    steps: [],
    extraField: "not-allowed"
  });
  assert.equal(badEscalation.success, false);

  const badSubtask = subtaskSchema.safeParse({
    task: "Search docs",
    specialist: "retrieval",
    targetModel: "free",
    extra: true
  });
  assert.equal(badSubtask.success, false);
});

await test("More than 3 subtasks fails validation", async () => {
  const result = escalationSchema.safeParse({
    mode: "ESCALATE",
    targetModel: "premium",
    specialist: "architect",
    steps: ["Step 1"],
    subtasks: [
      { task: "Task 1", specialist: "retrieval", targetModel: "free" },
      { task: "Task 2", specialist: "coding", targetModel: "premium" },
      { task: "Task 3", specialist: "database", targetModel: "premium" },
      { task: "Task 4", specialist: "infrastructure", targetModel: "premium" }
    ]
  });

  assert.equal(result.success, false);
});

await test("Rationale allows up to 400 chars and rejects > 400 chars", async () => {
  const okResult = escalationSchema.safeParse({
    mode: "DIRECT",
    targetModel: "free",
    specialist: "general",
    steps: [],
    rationale: "a".repeat(400)
  });
  assert.equal(okResult.success, true);

  const tooLong = escalationSchema.safeParse({
    mode: "DIRECT",
    targetModel: "free",
    specialist: "general",
    steps: [],
    rationale: "a".repeat(401)
  });
  assert.equal(tooLong.success, false);
});

await test("Valid rationale and 2-3 subtasks parse through routeIntent", async () => {
  const subtasks = [
    { task: "Look up deployment runbook", specialist: "retrieval", targetModel: "free" },
    { task: "Write Docker configuration", specialist: "infrastructure", targetModel: "premium" }
  ];
  const result = await routeIntent(
    "Check our runbook and build a Docker deployment",
    "wcm77-task-1",
    {
      model: mockModel({
        structured: {
          mode: "ESCALATE",
          targetModel: "premium",
          specialist: "infrastructure",
          steps: ["Retrieve runbook", "Prepare Docker config"],
          rationale: "  Spans doc lookup and Docker infra; splitting minimizes cost.  ",
          subtasks
        }
      })
    }
  );

  assert.equal(result.mode, "ESCALATE");
  assert.equal(result.targetModel, "premium");
  assert.equal(result.rationale, "Spans doc lookup and Docker infra; splitting minimizes cost.");
  assert.deepEqual(result.subtasks, subtasks);
});

await test("JSON repair path parses valid rationale and subtasks", async () => {
  const repairedPayload = {
    mode: "ESCALATE",
    targetModel: "premium",
    specialist: "coding",
    steps: ["Search API docs", "Implement handler"],
    rationale: "Repaired routing splits lightweight retrieval from code implementation.",
    subtasks: [
      { task: "Retrieve API spec", specialist: "retrieval", targetModel: "free" },
      { task: "Implement endpoint handler", specialist: "coding", targetModel: "premium" }
    ]
  };

  const result = await routeIntent(
    "Find our API spec and implement the endpoint in JavaScript",
    "wcm77-task-2",
    {
      model: mockModel({
        structured: { mode: "INVALID" },
        repaired: `\`\`\`json\n${JSON.stringify(repairedPayload)}\n\`\`\``
      })
    }
  );

  assert.equal(result.mode, "ESCALATE");
  assert.equal(result.specialist, "coding");
  assert.equal(result.rationale, repairedPayload.rationale);
  assert.deepEqual(result.subtasks, repairedPayload.subtasks);
});

await test("Failed JSON repair falls back to SAFE_ESCALATION_DECISION with rationale and empty subtasks", async () => {
  const result = await routeIntent(
    "Do something ambiguous",
    "wcm77-task-3",
    {
      model: mockModel({
        structured: { mode: "INVALID" },
        repaired: "not valid json"
      })
    }
  );

  assert.equal(result.mode, "ESCALATE");
  assert.equal(result.targetModel, "premium");
  assert.equal(result.specialist, "general");
  assert.ok(typeof result.rationale === "string" && result.rationale.length > 0);
  assert.deepEqual(result.subtasks, []);
});

await test("Deterministic rationale synthesized when injected model omits rationale", async () => {
  const directResult = await routeIntent("Hello", "wcm77-task-4", {
    model: mockModel({
      structured: {
        mode: "DIRECT",
        targetModel: "free",
        specialist: "general",
        steps: []
      }
    })
  });
  assert.equal(directResult.mode, "DIRECT");
  assert.equal(directResult.targetModel, LIVE_PROVIDER_MODELS.gemini);
  assert.ok(directResult.rationale.includes("DIRECT"));
  assert.ok(directResult.rationale.includes("general"));
  assert.deepEqual(directResult.subtasks, []);

  const escalateResult = await routeIntent("Optimize SQL", "wcm77-task-5", {
    model: mockModel({
      structured: {
        mode: "ESCALATE",
        targetModel: "premium",
        specialist: "database",
        steps: ["Inspect query plan"]
      }
    })
  });
  assert.equal(escalateResult.mode, "ESCALATE");
  assert.equal(escalateResult.targetModel, "premium");
  assert.ok(escalateResult.rationale.includes("database"));
  assert.ok(escalateResult.rationale.includes("premium"));
  assert.deepEqual(escalateResult.subtasks, []);
});

await test("mockRoute returns subtasks: [] for single-domain and splits compound short prompts", async () => {
  const previousMockMode = process.env.MOCK_AGENTS;
  process.env.MOCK_AGENTS = "true";
  try {
    const single = await routeIntent("Create a Docker deployment", "wcm77-task-6");
    assert.equal(single.specialist, "infrastructure");
    assert.deepEqual(single.subtasks, []);
    assert.ok(typeof single.rationale === "string" && single.rationale.length > 0);

    const direct = await routeIntent("Hi there", "wcm77-task-7");
    assert.equal(direct.mode, "DIRECT");
    assert.equal(direct.targetModel, LIVE_PROVIDER_MODELS.gemini);
    assert.deepEqual(direct.steps, []);
    assert.deepEqual(direct.subtasks, []);
    assert.ok(typeof direct.rationale === "string" && direct.rationale.length > 0);

    // Short prompt matching 2 distinct domains (database + infrastructure) where legacy `complex` is false
    const compoundShort = await routeIntent("SQL schema and Docker deploy", "wcm77-task-8");
    assert.equal(compoundShort.mode, "ESCALATE");
    assert.equal(compoundShort.targetModel, "premium");
    assert.equal(compoundShort.subtasks.length, 2);
    assert.ok(compoundShort.steps.length >= 2, "Compound short prompt must populate non-empty steps");
    assert.ok(compoundShort.rationale.length > 0);

    // Compound prompt with mixed free/premium tiers (retrieval + coding)
    const compoundMixed = await routeIntent(
      "Search knowledge docs and implement JavaScript code",
      "wcm77-task-9"
    );
    assert.equal(compoundMixed.mode, "ESCALATE");
    assert.equal(compoundMixed.subtasks.length, 2);
    const tiers = new Set(compoundMixed.subtasks.map((s) => s.targetModel));
    assert.equal(tiers.has("free"), true);
    assert.equal(tiers.has("premium"), true);
  } finally {
    if (previousMockMode === undefined) {
      delete process.env.MOCK_AGENTS;
    } else {
      process.env.MOCK_AGENTS = previousMockMode;
    }
  }
});

console.log(`SUCCESS: ${passed}/9 WCM-77 supervisor splitting tests passed`);
