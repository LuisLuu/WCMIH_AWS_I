import { setTimeout as sleep } from "node:timers/promises";
import { createWorkflowTrace } from "./workflowTrace.js";

const specialistByNode = {
  specialist_node: "general",
  retrieval_specialist_node: "retrieval",
  architect_specialist_node: "architect"
};

export function formatSSE(event, data) {
  if (
    typeof event !== "string" ||
    !/^[a-z][a-z0-9_-]*$/i.test(event)
  ) {
    throw new Error("INVALID_SSE_EVENT");
  }

  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function sendSSE(res, event, data) {
  if (res.destroyed || res.writableEnded) {
    return false;
  }

  res.write(formatSSE(event, data));
  return true;
}

/**
 * Local mock multi-agent streaming.
 * No external AI provider is called.
 */
export async function runMockStream({
  send,
  signal,
  delayMs = 150
}) {
  if (typeof send !== "function") {
    throw new Error("INVALID_SEND_FUNCTION");
  }

  const events = [
    ["agent_start", {
      agent: "supervisor",
      message: "Analyzing user request"
    }],
    ["agent_end", {
      agent: "supervisor",
      message: "Routing completed"
    }],
    ["agent_start", {
      agent: "specialist",
      message: "Processing task"
    }],
    ["token", {
      agent: "specialist",
      content: "Hello "
    }],
    ["token", {
      agent: "specialist",
      content: "from Project V"
    }],
    ["agent_end", {
      agent: "specialist",
      message: "Task completed"
    }]
  ];

  try {
    signal?.throwIfAborted();

    for (const [event, data] of events) {
      await sleep(delayMs, undefined, { signal });
      signal?.throwIfAborted();

      await send(event, data);
    }

    signal?.throwIfAborted();
    await send("done", { status: "completed" });

    return { status: "completed" };
  } catch (error) {
    if (signal?.aborted || error.name === "AbortError") {
      return { status: "cancelled" };
    }

    throw error;
  }
}

/**
 * WCM-39: Stream real LangGraph execution events.
 * The graph is injected for independent testing.
 */
export async function runGraphStream({
  graph,
  prompt,
  userId,
  threadId,
  signal,
  send,
  onApprovalRequired
}) {
  if (!graph || typeof graph.streamEvents !== "function") {
    throw new Error("LANGGRAPH_NOT_AVAILABLE");
  }

  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("INVALID_PROMPT");
  }

  if (typeof send !== "function") {
    throw new Error("INVALID_SEND_FUNCTION");
  }

  try {
    await send(
  "workflow_trace",
  createWorkflowTrace("routing", { threadId })
);
    const events = graph.streamEvents(
      {
        taskId: threadId,
        userId,
        prompt: prompt.trim(),
        messages: [{
          role: "user",
          content: prompt.trim(),
          createdAt: new Date().toISOString()
        }]
      },
      {
        version: "v2",
        configurable: {
          thread_id: threadId
        },
        signal
      }
    );

    let emittedToken = false;
    let activeGraphNode = null;

    for await (const event of events) {
      signal?.throwIfAborted();

      if (event.event === "on_chat_model_stream") {
        const content = event.data?.chunk?.content;
        const graphNode = event.metadata?.langgraph_node ??
          activeGraphNode;

        if (
          graphNode !== "supervisor_node" &&
          typeof content === "string" &&
          content
        ) {
          emittedToken = true;
          await send("token", {
            content
          });
        }
      }

      if (event.event === "on_chain_start" && event.name) {
        if (event.name === "supervisor_node" ||
            Object.hasOwn(specialistByNode, event.name)) {
          activeGraphNode = event.name;
        }

        await send("agent_start", {
          agent: event.name
        });

        if (Object.hasOwn(specialistByNode, event.name)) {
          await send(
            "workflow_trace",
            createWorkflowTrace("specialist_active", {
              specialist: specialistByNode[event.name],
              model: null,
              threadId
            })
          );
        }

      }

      if (event.event === "on_chain_end" && event.name) {
        await send("agent_end", {
          agent: event.name
        });
        if (event.name === activeGraphNode) {
          activeGraphNode = null;
        }
      }
    }

    signal?.throwIfAborted();

    const state = await graph.getState({
      configurable: {
        thread_id: threadId
      }
    });

    const awaitingApproval = Boolean(state?.next?.length);

    const status = awaitingApproval
      ? "awaiting_approval"
      : "completed";

    const finalOutput = state?.values?.output;
    if (
      !awaitingApproval &&
      !emittedToken &&
      typeof finalOutput === "string" &&
      finalOutput
    ) {
      await send("token", {
        agent: state?.values?.specialist || "specialist",
        content: finalOutput
      });
    }

    if (awaitingApproval) {
      await send(
  "workflow_trace",
  createWorkflowTrace("awaiting_approval", {
    specialist: state?.values?.specialist ?? null,
    model: state?.values?.targetModel ?? null,
    threadId
  })
);
      let approvalPayload = {
        threadId,
        status
      };

      if (typeof onApprovalRequired === "function") {
        const extra = await onApprovalRequired({
          threadId,
          prompt: prompt.trim(),
          specialist: state?.values?.specialist || "general",
          targetModel: state?.values?.targetModel || "premium",
          steps: Array.isArray(state?.values?.steps)
            ? state.values.steps
            : [],
          stateValues: state?.values || {}
        });

        if (extra && typeof extra === "object") {
          approvalPayload = {
            ...approvalPayload,
            ...extra
          };
        }
      }

      await send("approval_required", approvalPayload);
    }

    if (status === "completed") {
  await send(
    "workflow_trace",
    createWorkflowTrace("completed", {
      specialist: state?.values?.specialist ?? null,
      model: state?.values?.targetModel ?? null,
      threadId
    })
  );
}

await send("done", {
  status
});

    return { status };
  } catch (error) {
    if (signal?.aborted || error.name === "AbortError") {
      return { status: "cancelled" };
    }

    throw error;
  }
}