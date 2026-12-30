
import assert from "node:assert/strict";
import { runGraphStream } from "../src/streaming/streamService.js";

let passed = 0;

function check(name, actual, expected) {
  assert.deepEqual(actual, expected);
  console.log(`PASS ${++passed}: ${name}`);
}

function createMockGraph(awaitingApproval = false) {
  return {
    async *streamEvents(input, config) {
      assert.equal(input.prompt, "Hello Project V");
      assert.equal(config.version, "v2");
      assert.equal(config.configurable.thread_id, "wcm39-test");

      yield {
        event: "on_chain_start",
        name: "supervisor_node"
      };

      yield {
        event: "on_chain_end",
        name: "supervisor_node"
      };

      yield {
        event: "on_chain_start",
        name: "specialist_node"
      };

      yield {
        event: "on_chat_model_stream",
        data: {
          chunk: { content: "Hello " }
        }
      };

      yield {
        event: "on_chat_model_stream",
        data: {
          chunk: { content: "from Project V" }
        }
      };

      yield {
        event: "on_chain_end",
        name: "specialist_node"
      };
    },

    async getState() {
      return {
        next: awaitingApproval ? ["human_approval_node"] : []
      };
    }
  };
}

const received = [];

const result = await runGraphStream({
  graph: createMockGraph(),
  prompt: "Hello Project V",
  threadId: "wcm39-test",
  send: async (event, data) => {
    received.push({ event, data });
  }
});

// WCM-56: Keep legacy WCM-39 event assertions
// independent from new workflow trace events.
const legacyReceived = received.filter(
  ({ event }) => event !== "workflow_trace"
);

check("Graph execution completed", result.status, "completed");

check("Supervisor start emitted", legacyReceived[0].event, "agent_start");

check("Supervisor name correct", legacyReceived[0].data.agent, "supervisor_node");

check("Supervisor end emitted", legacyReceived[1].event, "agent_end");

check("Specialist start emitted", legacyReceived[2].event, "agent_start");

check("First token emitted", legacyReceived[3].data.content, "Hello ");

check("Second token emitted", legacyReceived[4].data.content, "from Project V");

check("Specialist end emitted", legacyReceived[5].event, "agent_end");

check("Done event emitted", legacyReceived.at(-1).event, "done");

check("Done status correct", legacyReceived.at(-1).data.status, "completed");

const routingTokenEvents = [];
const graphWithSupervisorOutput = {
  async *streamEvents() {
    yield { event: "on_chain_start", name: "supervisor_node" };
    yield {
      event: "on_chat_model_stream",
      metadata: { langgraph_node: "supervisor_node" },
      data: { chunk: { content: '{"mode":"DIRECT",' } }
    };
    yield {
      event: "on_chat_model_stream",
      data: { chunk: { content: '"targetModel":"free"}' } }
    };
    yield { event: "on_chain_end", name: "supervisor_node" };
    yield { event: "on_chain_start", name: "specialist_node" };
    yield {
      event: "on_chat_model_stream",
      data: { chunk: { content: "User-facing answer" } }
    };
    yield { event: "on_chain_end", name: "specialist_node" };
  },
  async getState() {
    return {
      next: [],
      values: { output: "User-facing answer", specialist: "general" }
    };
  }
};

await runGraphStream({
  graph: graphWithSupervisorOutput,
  prompt: "Hello Project V",
  threadId: "wcm53-supervisor-output",
  send: async (event, data) => {
    if (event === "token") routingTokenEvents.push(data.content);
  }
});

check(
  "Supervisor structured output is never sent as chat tokens",
  routingTokenEvents,
  ["User-facing answer"]
);

const approvalEvents = [];

const approval = await runGraphStream({
  graph: createMockGraph(true),
  prompt: "Hello Project V",
  threadId: "wcm39-test",
  send: async (event, data) => {
    approvalEvents.push({ event, data });
  }
});

check("Approval status", approval.status, "awaiting_approval");
check(
  "Approval event emitted",
  approvalEvents.at(-2).event,
  "approval_required"
);
check(
  "Approval thread ID preserved",
  approvalEvents.at(-2).data.threadId,
  "wcm39-test"
);
check(
  "Approval done status",
  approvalEvents.at(-1).data.status,
  "awaiting_approval"
);

const controller = new AbortController();
controller.abort();

const cancelled = await runGraphStream({
  graph: createMockGraph(),
  prompt: "Hello Project V",
  threadId: "wcm39-test",
  signal: controller.signal,
  send: async () => {}
});

check("Aborted stream cancelled", cancelled.status, "cancelled");

console.log(`SUCCESS: ${passed}/16 WCM-39 service tests passed`);
