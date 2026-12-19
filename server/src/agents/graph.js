import {
  Annotation,
  StateGraph,
  START,
  END,
  interrupt
} from "@langchain/langgraph";

import { MemorySaver } from "@langchain/langgraph";
import { AIMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import {
  collectModelStream,
  executeModelWithFailover,
  recordProviderUsage
} from "../config/models.js";
import { routeIntent } from "./supervisor.js";
import { invokeRetrievalAgent } from "./specialists/retrievalAgent.js";
import { invokeArchitectAgent } from "./specialists/architectAgent.js";

// Re-export invokeRetrievalAgent so test-wcm38 and other callers can import from graph.js
export { invokeRetrievalAgent, invokeArchitectAgent };

const MAX_HISTORY_MESSAGES = 12;

function buildSpecialistMessages(state, systemPrompt) {
  const history = Array.isArray(state.messages)
    ? state.messages
        .filter(
          (msg) =>
            msg &&
            (msg.role === "user" || msg.role === "assistant") &&
            typeof msg.content === "string" &&
            msg.content.trim()
        )
        .slice(-MAX_HISTORY_MESSAGES)
    : [];

  const formatted = [new SystemMessage(systemPrompt)];

  for (const msg of history) {
    if (msg.role === "assistant") {
      formatted.push(new AIMessage(msg.content));
    } else {
      formatted.push(new HumanMessage(msg.content));
    }
  }

  const currentPrompt = String(state.prompt || "").trim();
  const lastMsg = history[history.length - 1];
  if (
    currentPrompt &&
    (!lastMsg ||
      lastMsg.role !== "user" ||
      lastMsg.content.trim() !== currentPrompt)
  ) {
    formatted.push(new HumanMessage(currentPrompt));
  }

  return formatted;
}

// WCM-35: Real LangGraph state schema
export const GraphState = Annotation.Root({
  taskId: Annotation(),
  userId: Annotation(),
  prompt: Annotation(),
  mode: Annotation(),
  targetModel: Annotation(),
  specialist: Annotation(),
  steps: Annotation(),
  human_approval: Annotation(),
  output: Annotation(),
  status: Annotation(),
  messages: Annotation({
    reducer: (current = [], update = []) => [...current, ...update],
    default: () => []
  })
});

async function supervisorNode(state, router = routeIntent, config = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const result = await router(
    state.prompt,
    state.taskId,
    { userId: state.userId, signal }
  );

  return {
    mode: result.mode,
    targetModel: result.targetModel,
    specialist: result.specialist ?? "general",
    steps: result.steps,
    status: "routed"
  };
}

// Route based on the Supervisor decision.
function routeAfterSupervisor(state) {
  if (state.mode === "ESCALATE") {
    return "human_approval_node";
  }

  return routeToSpecialist(state);
}

// Human approval gate, using real LangGraph interrupt.
async function humanApprovalNode(state) {
  const decision = interrupt({
    taskId: state.taskId,
    targetModel: state.targetModel,
    steps: state.steps,
    message: "Approval required"
  });

  if (
    !decision ||
    !["APPROVE", "DOWNGRADE", "REJECT"].includes(
      decision.decision
    )
  ) {
    throw new Error("INVALID_APPROVAL_DECISION");
  }

  return {
    human_approval: decision.decision,
    targetModel:
      decision.decision === "DOWNGRADE"
        ? "free"
        : state.targetModel,
    status:
      decision.decision === "REJECT"
        ? "rejected"
        : "approved"
  };
}

function routeAfterApproval(state) {
  return state.status === "rejected"
    ? END
    : routeToSpecialist(state);
}

// Dynamic specialist router
function routeToSpecialist(state) {
  const specialist = state.specialist ?? "general";
  if (specialist === "retrieval") {
    return "retrieval_specialist_node";
  }
  if (specialist === "architect") {
    return "architect_specialist_node";
  }
  return "specialist_node";
}

// Default generic specialist node (preserves backward compatibility with WCM-35/36 mocks)
async function specialistNode(state, config = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const specialist = state.specialist ?? "general";
  let output;
  if (process.env.MOCK_AGENTS === "true") {
    output = `MOCK SPECIALIST RESULT: ${state.prompt}`;
  } else {
    const systemPrompt =
      `You are the ${specialist} specialist. Give a clear, accurate answer using the conversation history when relevant. ` +
      "Do not claim to have performed actions that you have not performed.";

    const messages = buildSpecialistMessages(state, systemPrompt);

    const {
      content,
      usageResponse,
      provider,
      modelName,
      latencyMs,
      ttftMs
    } = await executeModelWithFailover({
      userId: state.userId,
      tier: state.targetModel,
      signal,
      execute: async ({ model, signal: attemptSignal }) =>
        collectModelStream(model, messages, { signal: attemptSignal })
    });

    signal?.throwIfAborted();

    if (!content.trim()) {
      throw new Error("SPECIALIST_RETURNED_EMPTY_RESPONSE");
    }

    if (state.userId && provider !== "mock") {
      await recordProviderUsage({
        response: usageResponse,
        provider,
        modelName,
        userId: state.userId,
        sessionId: state.taskId,
        agentId: specialist,
        latencyMs,
        ttftMs
      });
    }
    output = content;
  }

  return {
    output,
    status: "completed",
    specialist,
    messages: [{
      role: "assistant",
      content: output,
      createdAt: new Date().toISOString()
    }]
  };
}

// Specialized retrieval agent node (WCM-38 / Track 2)
async function retrievalSpecialistNode(state, config = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const result = await invokeRetrievalAgent(state.prompt, {
    userId: state.userId,
    sessionId: state.taskId,
    targetModel: state.targetModel,
    signal
  });
  const output = result.answer || `RETRIEVAL_COMPLETED: ${state.prompt}`;
  return {
    output,
    status: "completed",
    specialist: "retrieval",
    messages: [{
      role: "assistant",
      content: output,
      createdAt: new Date().toISOString()
    }]
  };
}

// Specialized architecture & execution agent node (WCM-46 / Track 2)
async function architectSpecialistNode(state, config = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const result = await invokeArchitectAgent(state.prompt, {
    taskId: state.taskId,
    userId: state.userId,
    targetModel: state.targetModel,
    signal
  });
  const output = result.answer || `ARCHITECT_ANALYSIS_COMPLETED: ${state.prompt}`;
  return {
    output,
    status: "completed",
    specialist: "architect",
    messages: [{
      role: "assistant",
      content: output,
      createdAt: new Date().toISOString()
    }]
  };
}

export function createProjectGraph(
  checkpointer,
  { router = routeIntent } = {}
) {
  const workflow = new StateGraph(GraphState)
    .addNode(
      "supervisor_node",
      (state, config) => supervisorNode(state, router, config)
    )
    .addNode("human_approval_node", humanApprovalNode)
    .addNode("specialist_node", specialistNode)
    .addNode("retrieval_specialist_node", retrievalSpecialistNode)
    .addNode("architect_specialist_node", architectSpecialistNode)

    .addEdge(START, "supervisor_node")

    .addConditionalEdges(
      "supervisor_node",
      routeAfterSupervisor,
      ["human_approval_node", "specialist_node", "retrieval_specialist_node", "architect_specialist_node"]
    )

    .addConditionalEdges(
      "human_approval_node",
      routeAfterApproval,
      [END, "specialist_node", "retrieval_specialist_node", "architect_specialist_node"]
    )

    .addEdge("specialist_node", END)
    .addEdge("retrieval_specialist_node", END)
    .addEdge("architect_specialist_node", END);

  return workflow.compile({
    checkpointer
  });
}

// Initial in-memory checkpointer for unit testing.
export const graph = createProjectGraph(
  new MemorySaver()
);
