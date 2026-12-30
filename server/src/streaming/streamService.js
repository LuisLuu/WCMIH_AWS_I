import { setTimeout as sleep } from "node:timers/promises";
import { withAbortSignal } from "../config/models.js";
import { isAbortError } from "./streamErrorFormatter.js";
import { createWorkflowTrace } from "./workflowTrace.js";

const specialistByNode = {
  specialist_node: "general",
  retrieval_specialist_node: "retrieval",
  architect_specialist_node: "architect",
  subtask_orchestrator_node: "multi_specialist"
};

export function normalizeOrchestratorDecision(source) {
  if (!source || typeof source !== "object") {
    return null;
  }

  const mode =
    typeof source.mode === "string" && source.mode.trim()
      ? source.mode.trim()
      : null;
  const specialist =
    typeof source.specialist === "string" && source.specialist.trim()
      ? source.specialist.trim()
      : "general";
  const targetModel =
    typeof source.targetModel === "string" && source.targetModel.trim()
      ? source.targetModel.trim()
      : null;
  const rationale =
    typeof source.rationale === "string" && source.rationale.trim()
      ? source.rationale.trim()
      : null;
  const steps = Array.isArray(source.steps) ? source.steps : [];
  const subtasks = Array.isArray(source.subtasks) ? source.subtasks : [];

  if (!mode && !rationale && steps.length === 0 && subtasks.length === 0) {
    return null;
  }

  return {
    mode: mode || "DIRECT",
    specialist,
    targetModel,
    rationale,
    steps,
    subtasks
  };
}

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
  if (res.destroyed || res.writableEnded || res.socket?.destroyed) {
    return false;
  }

  try {
    res.write(formatSSE(event, data));
    return true;
  } catch {
    return false;
  }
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
    if (isAbortError(error, signal)) {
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
  selectedDocumentIds = [],
  selectedDocumentNames = [],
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

  return withAbortSignal(signal, async () => {
    try {
      signal?.throwIfAborted();

      await send(
        "workflow_trace",
        createWorkflowTrace("routing", { threadId })
      );
      signal?.throwIfAborted();

      const events = graph.streamEvents(
        {
          taskId: threadId,
          userId,
          prompt: prompt.trim(),
          selectedDocumentIds: Array.isArray(selectedDocumentIds) ? selectedDocumentIds : [],
          selectedDocumentNames: Array.isArray(selectedDocumentNames) ? selectedDocumentNames : [],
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
      let orchestratorDecision = null;
      let emittedOrchestratorDecision = false;

      const iterator = events[Symbol.asyncIterator]();
      const closeIterator = () => {
        try {
          if (typeof events?.cancel === "function") {
            Promise.resolve(events.cancel()).catch(() => {});
          } else if (typeof iterator?.return === "function") {
            Promise.resolve(iterator.return()).catch(() => {});
          }
        } catch {
          // Ignore iterator cleanup errors during cancellation
        }
      };

      let onAbort = null;
      let abortPromise = null;
      if (signal) {
        abortPromise = new Promise((_, reject) => {
          onAbort = () => {
            closeIterator();
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : Object.assign(new Error("STREAM_ABORTED"), { name: "AbortError" })
            );
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        });
        abortPromise.catch(() => {});
      }

      let iteratorDone = false;
      try {
        while (true) {
          signal?.throwIfAborted();
          const nextPromise = iterator.next();
          if (signal) {
            nextPromise.catch(() => {});
          }
          const step = abortPromise
            ? await Promise.race([nextPromise, abortPromise])
            : await nextPromise;
          if (step.done) {
            iteratorDone = true;
            break;
          }

          signal?.throwIfAborted();
          const event = step.value;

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
            if (event.name === "supervisor_node") {
              const decision = normalizeOrchestratorDecision(event.data?.output);
              if (decision) {
                orchestratorDecision = decision;
                emittedOrchestratorDecision = true;
                await send("orchestrator_decision", decision);
                signal?.throwIfAborted();
              }
            }
            await send("agent_end", {
              agent: event.name
            });
            if (event.name === activeGraphNode) {
              activeGraphNode = null;
            }
          }
        }
      } finally {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
        if (!iteratorDone) {
          closeIterator();
        }
      }

      signal?.throwIfAborted();

      const state = await graph.getState({
        configurable: {
          thread_id: threadId
        }
      });

      signal?.throwIfAborted();

      if (!emittedOrchestratorDecision) {
        const fallbackDecision = normalizeOrchestratorDecision(state?.values);
        if (fallbackDecision) {
          orchestratorDecision = fallbackDecision;
          emittedOrchestratorDecision = true;
          await send("orchestrator_decision", fallbackDecision);
          signal?.throwIfAborted();
        }
      }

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
        const rationale =
          typeof state?.values?.rationale === "string"
            ? state.values.rationale
            : (orchestratorDecision?.rationale ?? null);
        const subtasks = Array.isArray(state?.values?.subtasks)
          ? state.values.subtasks
          : (Array.isArray(orchestratorDecision?.subtasks)
              ? orchestratorDecision.subtasks
              : []);

        let approvalPayload = {
          threadId,
          status,
          rationale,
          subtasks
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
            rationale,
            subtasks,
            stateValues: state?.values || {}
          });

          if (extra && typeof extra === "object") {
            approvalPayload = {
              ...approvalPayload,
              ...extra,
              rationale:
                typeof extra.rationale === "string"
                  ? extra.rationale
                  : rationale,
              subtasks: Array.isArray(extra.subtasks)
                ? extra.subtasks
                : subtasks
            };
          }
        }

        signal?.throwIfAborted();
        await send("approval_required", approvalPayload);
      }

      const sources = Array.isArray(state?.values?.ragSources)
        ? state.values.ragSources
        : [];

      if (status === "completed") {
        if (sources.length > 0) {
          signal?.throwIfAborted();
          await send("sources", {
            sources
          });
        }
        await send(
          "workflow_trace",
          createWorkflowTrace("completed", {
            specialist: state?.values?.specialist ?? null,
            model: state?.values?.targetModel ?? null,
            threadId
          })
        );
      }

      const subtaskResults = Array.isArray(state?.values?.subtaskResults)
        ? state.values.subtaskResults
        : [];

      signal?.throwIfAborted();
      await send("done", {
        status,
        ...(status === "completed" && sources.length > 0 ? { sources } : {}),
        ...(status === "completed" && subtaskResults.length > 0
          ? { subtaskResults }
          : {})
      });

      return {
        status,
        output: typeof finalOutput === "string" ? finalOutput : null,
        orchestratorDecision,
        subtaskResults,
        sources
      };
    } catch (error) {
      if (isAbortError(error, signal)) {
        return { status: "cancelled" };
      }

      throw error;
    }
  });
}