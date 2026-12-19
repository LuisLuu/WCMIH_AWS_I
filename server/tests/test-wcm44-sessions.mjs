import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createSessionsRouter } from "../src/api/routes/sessions.js";
import { createProjectGraph } from "../src/agents/graph.js";
import { MemorySaver } from "@langchain/langgraph";
import { randomUUID } from "node:crypto";

process.env.MOCK_AGENTS = "true";

const userId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "22222222-2222-4222-8222-222222222222";
const now = new Date().toISOString();
const sessions = new Map();
const pendingActions = [{
  id: "33333333-3333-4333-8333-333333333333",
  session_id: null,
  user_id: userId,
  status: "PENDING",
  action_payload: { steps: ["Approve plan"] }
}];
let deletedThread = null;
let passed = 0;

function check(name, condition) {
  assert.ok(condition, name);
  console.log(`PASS ${++passed}: ${name}`);
}

const db = {
  async query(sql, params) {
    if (sql.includes("INSERT INTO sessions")) {
      const session = {
        id: params[0],
        user_id: params[1],
        title: params[2],
        workspace_type: "CHAT",
        created_at: now,
        updated_at: now
      };
      sessions.set(session.id, session);
      return { rows: [session] };
    }

    if (sql.includes("FROM sessions s")) {
      return {
        rows: [...sessions.values()]
          .filter(session => session.user_id === params[0])
          .map(({ id, title, workspace_type, created_at, updated_at }) => ({
            id,
            title,
            workspace_type,
            created_at,
            updated_at,
            pending_action_count: 0
          }))
      };
    }

    if (sql.includes("FROM pending_actions")) {
      return {
        rows: pendingActions.filter(action =>
          action.session_id === params[0] &&
          action.user_id === params[1] &&
          action.status === "PENDING"
        )
      };
    }

    if (sql.includes("FROM sessions")) {
      const session = sessions.get(params[0]);
      return {
        rows: session?.user_id === params[1] ? [session] : []
      };
    }

    throw new Error(`Unexpected SQL query: ${sql}`);
  },
  async connect() {
    return {
      async query(sql, params) {
        if (sql.includes("SELECT id FROM sessions")) {
          const session = sessions.get(params[0]);
          const owned = session?.user_id === params[1];
          return { rowCount: owned ? 1 : 0 };
        }
        if (sql.includes("DELETE FROM sessions")) {
          sessions.delete(params[0]);
          return { rowCount: 1 };
        }
        return { rowCount: 0, rows: [] };
      },
      release() {}
    };
  }
};

const graph = {
  async getState() {
    return {
      values: {
        messages: [
          { role: "user", content: "Deploy my service" },
          { role: "assistant", content: "Approval is required" }
        ]
      }
    };
  }
};

const router = createSessionsRouter({
  db,
  loadGraphRuntime: async () => ({
    graph,
    checkpointer: {
      async deleteThread(threadId) {
        deletedThread = threadId;
      }
    }
  }),
  createId: randomUUID
});

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  req.user = { sub: req.headers["x-test-user"] || userId };
  next();
});
app.use("/api/sessions", router);

const server = createServer(app);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/api/sessions`;

try {
  const createdResponse = await fetch(baseUrl, { method: "POST" });
  const created = await createdResponse.json();
  check("Session create returns 201", createdResponse.status === 201);
  check("New session starts with default title", created.session.title === "New Chat");

  pendingActions[0].session_id = created.session.id;

  const listResponse = await fetch(baseUrl);
  const list = await listResponse.json();
  check(
    "List only returns the authenticated user's sessions",
    list.sessions.length === 1 &&
      list.sessions[0].id === created.session.id
  );

  const hydratedResponse = await fetch(`${baseUrl}/${created.session.id}`);
  const hydrated = await hydratedResponse.json();
  check("Session history hydrates user and assistant messages",
    hydrated.messages.length === 2 &&
      hydrated.messages[0].role === "user" &&
      hydrated.messages[1].role === "assistant");
  check("Session hydration includes unresolved approvals",
    hydrated.pendingActions.length === 1 &&
      hydrated.pendingActions[0].status === "PENDING");

  const unownedResponse = await fetch(
    `${baseUrl}/${created.session.id}`,
    { headers: { "x-test-user": otherUserId } }
  );
  check("Unowned session is not exposed", unownedResponse.status === 404);

  const deletedResponse = await fetch(`${baseUrl}/${created.session.id}`, {
    method: "DELETE"
  });
  check("Delete session returns 204", deletedResponse.status === 204);
  check("Delete removes LangGraph checkpoints",
    deletedThread === created.session.id);

  const graphThread = randomUUID();
  const testGraph = createProjectGraph(new MemorySaver(), {
    router: async (prompt, taskId) => ({
      taskId,
      mode: "DIRECT",
      targetModel: "free",
      specialist: "general",
      steps: []
    })
  });

  for (const prompt of ["first message", "second message"]) {
    await testGraph.invoke({
      taskId: randomUUID(),
      prompt,
      messages: [{
        role: "user",
        content: prompt,
        createdAt: now
      }]
    }, {
      configurable: { thread_id: graphThread }
    });
  }

  const savedState = await testGraph.getState({
    configurable: { thread_id: graphThread }
  });
  check(
    "LangGraph checkpoints preserve multiple chat turns",
    savedState.values.messages.map(message => message.content).join("|") ===
      "first message|MOCK SPECIALIST RESULT: first message|second message|MOCK SPECIALIST RESULT: second message"
  );
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

console.log(`SUCCESS: ${passed}/9 WCM-44 tests passed`);
