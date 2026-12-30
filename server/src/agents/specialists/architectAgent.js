import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import {
  collectModelStream,
  executeModelWithFailover,
  getActiveAbortSignal,
  recordProviderUsage
} from '../../config/models.js';

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------
export const TRUTHFUL_PLANNING_NOTE =
  'You do not have live execution tools enabled in this chat, so you cannot directly provision, deploy, or modify cloud or external infrastructure. ' +
  'Present your response explicitly as an actionable plan, architectural blueprint, or copy-paste commands/scripts for the user to review and run themselves. ' +
  'Never claim that you will provision or deploy resources, or imply that you have already executed live changes.';

export const ARCHITECT_SYSTEM_PROMPT = `You are a High-Stakes Architecture & Execution Specialist. \
You analyze complex cloud system architectures, security postures, high-availability setups, \
and mission-critical deployment scripts. \
Because the actions you recommend carry significant operational, financial, or security risks, \
you formulate precise multi-step execution plans and explicitly escalate high-risk operational steps \
for premium model reasoning and human authorization. \
${TRUTHFUL_PLANNING_NOTE}`;

const SYSTEM_PROMPT = ARCHITECT_SYSTEM_PROMPT;

const DEFAULT_ARCHITECT_STEPS = [
  'Perform architectural boundary analysis',
  'Validate failover and zero-downtime constraints',
  'Audit database migration safety and security policies',
  'Request premium-model escalation for critical deployment'
];

function normalizeSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps
    .map((step) => (typeof step === 'string' ? step.trim() : ''))
    .filter(Boolean);
}

export function buildArchitectMessages(prompt, steps = [], history = []) {
  const cleanedSteps = normalizeSteps(steps);
  const stepsBlock =
    cleanedSteps.length > 0
      ? `\n\nPlanned execution steps:\n${cleanedSteps.map((s, idx) => `${idx + 1}. ${s}`).join('\n')}`
      : '';

  const priorTurns = Array.isArray(history)
    ? history
        .filter(
          (msg) =>
            msg &&
            (msg.role === 'user' || msg.role === 'assistant') &&
            typeof msg.content === 'string' &&
            msg.content.trim()
        )
        .slice(-12)
        .map((msg) =>
          msg.role === 'assistant'
            ? new AIMessage(msg.content)
            : new HumanMessage(msg.content)
        )
    : [];

  return [
    new SystemMessage(SYSTEM_PROMPT),
    ...priorTurns,
    new HumanMessage(`Architecture Task Analysis:\n\n${prompt}${stepsBlock}`)
  ];
}

// ---------------------------------------------------------------------------
// LangChain Tool: architecture_audit_tool
// ---------------------------------------------------------------------------
const architectureAuditTool = tool(
  async ({ targetSystem, riskLevel = 'HIGH' }) => {
    return JSON.stringify({
      auditStatus: 'COMPLETED',
      targetSystem,
      riskLevel,
      recommendation: `Architectural safeguard verification required before deploying modifications to ${targetSystem}.`,
      escalationRequired: riskLevel.toUpperCase() === 'HIGH' || riskLevel.toUpperCase() === 'CRITICAL'
    });
  },
  {
    name: 'architecture_audit',
    description: 'Perform an architectural risk audit on cloud systems, databases, or deployment topologies.',
    schema: z.object({
      targetSystem: z.string().describe('Target system or module being analyzed'),
      riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).default('HIGH').describe('Assessed operational risk tier')
    })
  }
);

/**
 * Invokes the Architecture & Execution Specialist.
 *
 * Pattern:
 *   1. Accept user architecture/execution prompt
 *   2. Evaluate risk and synthesize an architectural analysis
 *   3. Return structured analysis and escalation recommendations
 *
 * @param {string} prompt - The user prompt or task specification
 * @param {object} options
 * @param {string} [options.taskId] - Task identifier
 * @param {boolean} [options.requireEscalation] - Whether escalation was requested
 * @returns {Promise<{ answer: string, specialist: string, riskLevel: string, steps: string[] }>}
 */
export async function invokeArchitectAgent(prompt, options = {}) {
  const effectiveSignal = options.signal ?? getActiveAbortSignal();
  effectiveSignal?.throwIfAborted();

  const cleanedSteps = normalizeSteps(options.steps);
  const messages = buildArchitectMessages(prompt, cleanedSteps, options.history);

  const {
    content: answer,
    usageResponse,
    provider,
    modelName,
    tier,
    latencyMs,
    ttftMs
  } = await executeModelWithFailover({
    userId: options.userId,
    tier: options.targetModel,
    signal: effectiveSignal,
    execute: async ({ model, signal: attemptSignal }) =>
      collectModelStream(model, messages, { signal: attemptSignal })
  });
  effectiveSignal?.throwIfAborted();
  if (options.userId && provider !== "mock") {
    await recordProviderUsage({
      response: usageResponse,
      provider,
      modelName,
      tier,
      userId: options.userId,
      sessionId: options.taskId,
      agentId: "architect",
      latencyMs,
      ttftMs
    });
  }
  
  return {
    specialist: 'architect',
    answer,
    riskLevel: 'HIGH',
    steps: cleanedSteps.length > 0 ? cleanedSteps : [...DEFAULT_ARCHITECT_STEPS]
  };
}

export { architectureAuditTool };
