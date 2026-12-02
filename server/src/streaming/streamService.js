import { setTimeout as sleep } from "node:timers/promises";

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

function getModelName(event) {
  const candidates = [
    event.metadata?.ls_model_name,
    event.metadata?.model_name,
    event.data?.kwargs?.model,
    event.data?.kwargs?.model_name,
    event.data?.chunk?.response_metadata?.model_name,
    event.data?.chunk?.response_metadata?.model
  ];

  const model = candidates.find(
    value => typeof value === "string" && value.trim()
  );

  return model ? model.trim().slice(0, 100) : null;
}

function getSpecialistName(name) {
  return typeof name === "string" &&
    /(?:specialist|architect|retrieval)/i.test(name)
    ? name
    : null;
}

async function sendTrace(send, stage, details = {}) {
  await send("trace", {
    stage,
    timestamp: new Date().toISOString(),
    ...details
  });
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
    await sendTrace(send, "routing", { model: "mock-model" });

    for (const [event, data] of events) {
      await sleep(delayMs, undefined, { signal });
      signal?.throwIfAborted();

      await send(event, data);
      if (event === "agent_start" && data.agent === "specialist") {
        await sendTrace(send, "specialist_active", {
          agent: data.agent,
          model: "mock-model"
        });
      }
    }

    signal?.throwIfAborted();
    await sendTrace(send, "completed", { model: "mock-model" });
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
  threadId,
  signal,
  send,
  onApprovalRequired,
  onFailover,
  onModelUsage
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
    const events = graph.streamEvents(
      {
        taskId: threadId,
        prompt: prompt.trim()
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
    let activeModel = null;
    let activeAgent = "workflow";
    let activeAgentModel = null;
    let failedModel = null;

    for await (const event of events) {
      signal?.throwIfAborted();

      if (event.event === "on_chat_model_error") {
        failedModel = getModelName(event) || activeModel;
      }

      if (event.event === "on_chat_model_start") {
        const model = getModelName(event);
        let isFailover = false;
        if (failedModel && model && model !== failedModel) {
          await sendTrace(send, "failover", {
            fromModel: failedModel,
            model
          });
          if (typeof onFailover === "function") {
            await onFailover({
              fromModel: failedModel,
              toModel: model
            });
          }
          failedModel = null;
          isFailover = true;
        }
        if (model) {
          const isNewAgentModel = model !== activeAgentModel;
          activeModel = model;
          activeAgentModel = model;

          if (!isFailover && isNewAgentModel) {
            if (activeAgent === "supervisor_node") {
              await sendTrace(send, "routing", {
                agent: activeAgent,
                model
              });
            } else if (getSpecialistName(activeAgent)) {
              await sendTrace(send, "specialist_active", {
                agent: activeAgent,
                model
              });
            }
          }
        }
      }

      if (
        event.event === "on_chat_model_end" &&
        typeof onModelUsage === "function"
      ) {
        const modelName = getModelName(event) || activeModel;
        const usage =
          event.data?.output?.usage_metadata ??
          event.data?.output?.response_metadata?.tokenUsage;
        const promptTokens =
          usage?.input_tokens ?? usage?.prompt_tokens ??
          usage?.promptTokens;
        const completionTokens =
          usage?.output_tokens ?? usage?.completion_tokens ??
          usage?.completionTokens;

        if (
          modelName &&
          Number.isSafeInteger(promptTokens) &&
          promptTokens >= 0 &&
          Number.isSafeInteger(completionTokens) &&
          completionTokens >= 0
        ) {
          await onModelUsage({
            provider:
              event.metadata?.ls_provider ??
              event.data?.output?.response_metadata?.provider ??
              "unknown",
            agentId: activeAgent,
            modelName,
            promptTokens,
            completionTokens
          });
        }
      }

      if (event.event === "on_chat_model_stream") {
        const content = event.data?.chunk?.content;

        if (typeof content === "string" && content) {
          emittedToken = true;
          await send("token", {
            content
          });
        }
      }

      if (event.event === "on_chain_start" && event.name) {
        activeAgent = event.name;
        activeAgentModel = null;
        await send("agent_start", {
          agent: event.name
        });
        if (event.name === "supervisor_node") {
          await sendTrace(send, "routing", {
            agent: event.name,
            model: getModelName(event) || activeAgentModel
          });
        } else if (getSpecialistName(event.name)) {
          await sendTrace(send, "specialist_active", {
            agent: event.name,
            model: getModelName(event) || activeAgentModel
          });
        }
      }

      if (event.event === "on_chain_end" && event.name) {
        await send("agent_end", {
          agent: event.name
        });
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
      await sendTrace(send, "awaiting_approval", {
        agent: state?.values?.specialist || "general",
        model: activeModel
      });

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
    } else {
      await sendTrace(send, "completed", {
        model: activeModel
      });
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