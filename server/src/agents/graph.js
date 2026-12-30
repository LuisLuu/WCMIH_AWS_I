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
  normalizeModelTier,
  recordProviderUsage
} from "../config/models.js";
import { routeIntent } from "./supervisor.js";
import {
  buildRagSources,
  invokeRetrievalAgent,
  mergeRagSources
} from "./specialists/retrievalAgent.js";
import {
  invokeArchitectAgent,
  TRUTHFUL_PLANNING_NOTE
} from "./specialists/architectAgent.js";

// Re-export invokeRetrievalAgent so test-wcm38 and other callers can import from graph.js
export { invokeRetrievalAgent, invokeArchitectAgent, TRUTHFUL_PLANNING_NOTE };

const MAX_HISTORY_MESSAGES = 12;
export const MAX_SUBTASKS = 3;

const PLANNING_SPECIALISTS = new Set(["architect", "infrastructure"]);
const PLAN_LIKE_PROMPT_RE =
  /\b(deploy|deployment|provision|provisioning|terraform|cloudformation|kubernetes|k8s|helm|docker|ec2|ecs|eks|rds|s3|vpc|aws|gcp|azure|cloud|infrastructure|ci\/cd|pipeline|migrate|migration|rollout|blueprint|architect(?:ure)?|plan)\b/i;

export function isPlanLikePrompt(prompt = "") {
  return typeof prompt === "string" && PLAN_LIKE_PROMPT_RE.test(prompt);
}

function extractRagSourcesFromResult(result) {
  if (!result || typeof result !== "object") return [];
  if (Array.isArray(result.ragSources) && result.ragSources.length > 0) {
    return mergeRagSources([result.ragSources]);
  }
  if (Array.isArray(result.rawChunks) && result.rawChunks.length > 0) {
    return buildRagSources(result.rawChunks);
  }
  if (Array.isArray(result.sources) && result.sources.length > 0) {
    return mergeRagSources([result.sources]);
  }
  return [];
}

export function formatPlannedStepsSection(steps) {
  if (!Array.isArray(steps)) return "";
  const cleaned = steps
    .map((step) => (typeof step === "string" ? step.trim() : ""))
    .filter(Boolean);
  if (cleaned.length === 0) return "";
  return `Planned execution steps:\n${cleaned
    .map((step, idx) => `${idx + 1}. ${step}`)
    .join("\n")}`;
}

export function buildSpecialistSystemPrompt(
  specialist = "general",
  steps = [],
  options = {}
) {
  const normalizedSpecialist =
    typeof specialist === "string" && specialist.trim()
      ? specialist.trim().toLowerCase()
      : "general";
  const includePlanningGuardrail =
    PLANNING_SPECIALISTS.has(normalizedSpecialist) ||
    isPlanLikePrompt(options?.prompt);

  const basePrompt =
    `You are the ${specialist} specialist. Give a clear, accurate answer using the conversation history when relevant. ` +
    "Do not claim to have performed actions that you have not performed." +
    (includePlanningGuardrail ? ` ${TRUTHFUL_PLANNING_NOTE}` : "");
  const stepsSection = formatPlannedStepsSection(steps);
  return stepsSection ? `${basePrompt}\n\n${stepsSection}` : basePrompt;
}

export function formatMergedSubtaskMarkdown(subtaskResults = []) {
  return subtaskResults
    .map(
      (entry) =>
        `### Subtask ${entry.index + 1}: ${entry.task} (\`${entry.specialist}\` · \`${entry.targetModel}\`)\n\n${entry.output}`
    )
    .join("\n\n---\n\n");
}

export function extractConversationHistory(state, { excludeCurrentPrompt = false } = {}) {
  if (!Array.isArray(state?.messages)) return [];

  const filtered = state.messages
    .filter(
      (msg) =>
        msg &&
        (msg.role === "user" || msg.role === "assistant") &&
        typeof msg.content === "string" &&
        msg.content.trim()
    )
    .slice(-MAX_HISTORY_MESSAGES);

  if (excludeCurrentPrompt && filtered.length > 0) {
    const currentPrompt = String(state?.prompt || "").trim();
    const last = filtered[filtered.length - 1];
    if (
      currentPrompt &&
      last.role === "user" &&
      last.content.trim() === currentPrompt
    ) {
      return filtered.slice(0, -1);
    }
  }

  return filtered;
}

export function buildSpecialistMessages(state, systemPrompt) {
  const history = extractConversationHistory(state);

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

// WCM-35 / WCM-78: Real LangGraph state schema
export const GraphState = Annotation.Root({
  taskId: Annotation(),
  userId: Annotation(),
  prompt: Annotation(),
  selectedDocumentIds: Annotation(),
  selectedDocumentNames: Annotation(),
  mode: Annotation(),
  targetModel: Annotation(),
  specialist: Annotation(),
  steps: Annotation(),
  rationale: Annotation(),
  subtasks: Annotation(),
  subtaskResults: Annotation(),
  ragSources: Annotation(),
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

  const priorHistory = extractConversationHistory(state, {
    excludeCurrentPrompt: true
  });

  const result = await router(
    state.prompt,
    state.taskId,
    {
      userId: state.userId,
      signal,
      history: priorHistory,
      selectedDocumentIds: state.selectedDocumentIds,
      selectedDocumentNames: state.selectedDocumentNames
    }
  );

  return {
    mode: result.mode,
    targetModel: result.targetModel,
    specialist: result.specialist ?? "general",
    steps: Array.isArray(result.steps) ? result.steps : [],
    rationale: typeof result.rationale === "string" ? result.rationale : null,
    subtasks: Array.isArray(result.subtasks) ? result.subtasks : [],
    subtaskResults: [],
    ragSources: [],
    human_approval: null,
    output: null,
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
    rationale: state.rationale ?? null,
    subtasks: Array.isArray(state.subtasks) ? state.subtasks : [],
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
  if (Array.isArray(state.subtasks) && state.subtasks.length > 1) {
    return "subtask_orchestrator_node";
  }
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
async function specialistNode(state, config = {}, deps = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const executeModel = deps.executeModel || executeModelWithFailover;
  const specialist = state.specialist ?? "general";
  let output;
  if (process.env.MOCK_AGENTS === "true" && !deps.hasCustomExecuteModel) {
    output = `MOCK SPECIALIST RESULT: ${state.prompt}`;
  } else {
    const systemPrompt = buildSpecialistSystemPrompt(specialist, state.steps, {
      prompt: state.prompt
    });
    const messages = buildSpecialistMessages(state, systemPrompt);

    const {
      content,
      usageResponse,
      provider,
      modelName,
      tier,
      latencyMs,
      ttftMs
    } = await executeModel({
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
        tier,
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
async function retrievalSpecialistNode(state, config = {}, deps = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const priorHistory = extractConversationHistory(state, {
    excludeCurrentPrompt: true
  });
  const retrievalAgent = deps.retrievalAgent || invokeRetrievalAgent;
  const result = await retrievalAgent(state.prompt, {
    userId: state.userId,
    sessionId: state.taskId,
    targetModel: state.targetModel,
    steps: state.steps,
    history: priorHistory,
    documentIds: state.selectedDocumentIds,
    signal
  });
  const output = result.answer || `RETRIEVAL_COMPLETED: ${state.prompt}`;
  const ragSources = extractRagSourcesFromResult(result);
  return {
    output,
    ragSources,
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
async function architectSpecialistNode(state, config = {}, deps = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const priorHistory = extractConversationHistory(state, {
    excludeCurrentPrompt: true
  });
  const architectAgent = deps.architectAgent || invokeArchitectAgent;
  const result = await architectAgent(state.prompt, {
    taskId: state.taskId,
    userId: state.userId,
    targetModel: state.targetModel,
    steps: state.steps,
    history: priorHistory,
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

// WCM-78: Bounded sequential multi-subtask orchestrator (max 3 subtasks)
async function subtaskOrchestratorNode(state, config = {}, deps = {}) {
  const signal = config?.signal;
  signal?.throwIfAborted();

  const executeModel = deps.executeModel || executeModelWithFailover;
  const retrievalAgent = deps.retrievalAgent || invokeRetrievalAgent;
  const architectAgent = deps.architectAgent || invokeArchitectAgent;

  const isDowngraded = state.human_approval === "DOWNGRADE";
  const boundedSubtasks = (Array.isArray(state.subtasks) ? state.subtasks : []).slice(
    0,
    MAX_SUBTASKS
  );
  const subtaskResults = [];
  const collectedRagSources = [];

  for (let i = 0; i < boundedSubtasks.length; i += 1) {
    signal?.throwIfAborted();

    const raw = boundedSubtasks[i] || {};
    const task = String(raw.task || "").trim() || String(state.prompt || "").trim();
    const specialist = raw.specialist || state.specialist || "general";
    const targetModel = isDowngraded
      ? "free"
      : normalizeModelTier(raw.targetModel ?? state.targetModel);

    const originalPrompt = String(state.prompt || "").trim();
    const subtaskPrompt =
      originalPrompt && originalPrompt !== task
        ? `${task}\n\nOriginal user request: ${originalPrompt}`
        : task;
    const effectiveSteps =
      Array.isArray(state.steps) && state.steps.length > 0
        ? state.steps
        : [task];

    let subtaskOutput;

    const priorHistory = extractConversationHistory(state, {
      excludeCurrentPrompt: true
    });

    if (specialist === "retrieval") {
      if (process.env.MOCK_AGENTS === "true" && !deps.hasCustomRetrievalAgent) {
        subtaskOutput = `MOCK SUBTASK ${i + 1} [retrieval/${targetModel}]: ${task}`;
      } else {
        const res = await retrievalAgent(subtaskPrompt, {
          userId: state.userId,
          sessionId: state.taskId,
          targetModel,
          steps: effectiveSteps,
          history: priorHistory,
          documentIds: state.selectedDocumentIds,
          signal
        });
        subtaskOutput = res?.answer || `RETRIEVAL_COMPLETED: ${task}`;
        const extracted = extractRagSourcesFromResult(res);
        if (extracted.length > 0) {
          collectedRagSources.push(extracted);
        }
      }
    } else if (specialist === "architect") {
      if (process.env.MOCK_AGENTS === "true" && !deps.hasCustomArchitectAgent) {
        subtaskOutput = `MOCK SUBTASK ${i + 1} [architect/${targetModel}]: ${task}`;
      } else {
        const res = await architectAgent(subtaskPrompt, {
          taskId: state.taskId,
          userId: state.userId,
          targetModel,
          steps: effectiveSteps,
          history: priorHistory,
          signal
        });
        subtaskOutput = res?.answer || `ARCHITECT_ANALYSIS_COMPLETED: ${task}`;
      }
    } else {
      if (process.env.MOCK_AGENTS === "true" && !deps.hasCustomExecuteModel) {
        subtaskOutput = `MOCK SUBTASK ${i + 1} [${specialist}/${targetModel}]: ${task}`;
      } else {
        const systemPrompt = buildSpecialistSystemPrompt(
          specialist,
          effectiveSteps,
          { prompt: subtaskPrompt }
        );
        const messages = buildSpecialistMessages(
          { ...state, prompt: subtaskPrompt },
          systemPrompt
        );

        const {
          content,
          usageResponse,
          provider,
          modelName,
          tier,
          latencyMs,
          ttftMs
        } = await executeModel({
          userId: state.userId,
          tier: targetModel,
          signal,
          execute: async ({ model, signal: attemptSignal }) =>
            collectModelStream(model, messages, { signal: attemptSignal })
        });

        signal?.throwIfAborted();

        if (!String(content || "").trim()) {
          throw new Error("SPECIALIST_RETURNED_EMPTY_RESPONSE");
        }

        if (state.userId && provider !== "mock") {
          await recordProviderUsage({
            response: usageResponse,
            provider,
            modelName,
            tier,
            userId: state.userId,
            sessionId: state.taskId,
            agentId: specialist,
            latencyMs,
            ttftMs
          });
        }
        subtaskOutput = content;
      }
    }

    signal?.throwIfAborted();

    subtaskResults.push({
      index: i,
      task,
      specialist,
      targetModel,
      output: subtaskOutput
    });
  }

  const output = formatMergedSubtaskMarkdown(subtaskResults);
  const ragSources = mergeRagSources(collectedRagSources);

  return {
    output,
    subtaskResults,
    ragSources,
    status: "completed",
    specialist: state.specialist ?? boundedSubtasks[0]?.specialist ?? "general",
    targetModel: isDowngraded ? "free" : state.targetModel,
    messages: [{
      role: "assistant",
      content: output,
      createdAt: new Date().toISOString()
    }]
  };
}

export function createProjectGraph(
  checkpointer,
  {
    router = routeIntent,
    executeModel,
    retrievalAgent,
    architectAgent
  } = {}
) {
  const deps = {
    executeModel: executeModel || executeModelWithFailover,
    hasCustomExecuteModel: typeof executeModel === "function",
    retrievalAgent: retrievalAgent || invokeRetrievalAgent,
    hasCustomRetrievalAgent: typeof retrievalAgent === "function",
    architectAgent: architectAgent || invokeArchitectAgent,
    hasCustomArchitectAgent: typeof architectAgent === "function"
  };

  const specialistTargets = [
    "specialist_node",
    "retrieval_specialist_node",
    "architect_specialist_node",
    "subtask_orchestrator_node"
  ];

  const workflow = new StateGraph(GraphState)
    .addNode(
      "supervisor_node",
      (state, config) => supervisorNode(state, router, config)
    )
    .addNode("human_approval_node", humanApprovalNode)
    .addNode(
      "specialist_node",
      (state, config) => specialistNode(state, config, deps)
    )
    .addNode(
      "retrieval_specialist_node",
      (state, config) => retrievalSpecialistNode(state, config, deps)
    )
    .addNode(
      "architect_specialist_node",
      (state, config) => architectSpecialistNode(state, config, deps)
    )
    .addNode(
      "subtask_orchestrator_node",
      (state, config) => subtaskOrchestratorNode(state, config, deps)
    )

    .addEdge(START, "supervisor_node")

    .addConditionalEdges(
      "supervisor_node",
      routeAfterSupervisor,
      ["human_approval_node", ...specialistTargets]
    )

    .addConditionalEdges(
      "human_approval_node",
      routeAfterApproval,
      [END, ...specialistTargets]
    )

    .addEdge("specialist_node", END)
    .addEdge("retrieval_specialist_node", END)
    .addEdge("architect_specialist_node", END)
    .addEdge("subtask_orchestrator_node", END);

  return workflow.compile({
    checkpointer
  });
}

// Initial in-memory checkpointer for unit testing.
export const graph = createProjectGraph(
  new MemorySaver()
);
