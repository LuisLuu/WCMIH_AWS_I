
import assert from "node:assert/strict";
import { runGraphStream } from "../src/streaming/streamService.js";

const received = [];

const graph = {
  async *streamEvents() {
    yield {
      event: "on_chain_start",
      name: "specialist_node"
    };

    yield {
      event: "on_chat_model_stream",
      data: {
        chunk: {
          content: "Hello from specialist"
        }
      }
    };

    yield {
      event: "on_chain_end",
      name: "specialist_node"
    };
  },

  async getState() {
    return {
      next: [],
      values: {
        output: "Hello from specialist",
        specialist: "general",
        targetModel: "mock-model"
      }
    };
  }
};

const send = async (event, data) => {
  received.push({ event, data });
};

const result = await runGraphStream({
  graph,
  prompt: "Test WCM-56 SSE workflow trace",
  userId: "test-user",
  threadId: "test-thread",
  signal: new AbortController().signal,
  send
});

const traces = received
  .filter((item) => item.event === "workflow_trace")
  .map((item) => item.data);

assert.equal(result.status, "completed");

assert.ok(traces.some((trace) => trace.stage === "routing"));

assert.ok(
  traces.some((trace) => trace.stage === "specialist_active")
);

assert.ok(
  traces.some((trace) => trace.stage === "completed")
);

assert.ok(
  traces.every((trace) => !Number.isNaN(Date.parse(trace.timestamp)))
);

assert.ok(
  traces.every((trace) => trace.threadId === "test-thread")
);

assert.ok(
  received.some(
    (item) =>
      item.event === "token" &&
      item.data.content === "Hello from specialist"
  )
);

assert.ok(received.some((item) => item.event === "done"));

console.log("PASS 8/8 WCM-56 SSE integration checks");
