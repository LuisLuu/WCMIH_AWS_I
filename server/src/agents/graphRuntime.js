
import { createProjectGraph } from "./graph.js";
import { createPostgresCheckpointer } from "./postgresCheckpointer.js";
import { runGraphStream } from "../streaming/streamService.js";

let runtimePromise = null;

async function initializeRuntime() {
  const checkpointer = await createPostgresCheckpointer();

  return {
    graph: createProjectGraph(checkpointer),
    checkpointer
  };
}

export async function getGraphRuntime() {
  if (!runtimePromise) {
    runtimePromise = initializeRuntime().catch(error => {
      runtimePromise = null;
      throw error;
    });
  }

  return runtimePromise;
}

export async function getGraph() {
  const runtime = await getGraphRuntime();
  return runtime.graph;
}

export async function runGraphRuntimeStream(options) {
  const { graph } = await getGraphRuntime();
  return runGraphStream({
    graph,
    ...options
  });
}
