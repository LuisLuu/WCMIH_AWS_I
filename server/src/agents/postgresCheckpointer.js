import pg from "pg";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { buildDbSslConfig } from "../config/dbSsl.js";
import { logger } from "../config/logger.js";

const { Pool } = pg;

export async function createPostgresCheckpointer(env = process.env) {
  const databaseUrl = env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not configured");
  }

  const ssl = buildDbSslConfig(env);
  let checkpointer;

  if (ssl) {
    const checkpointerPool = new Pool({
      connectionString: databaseUrl,
      ssl,
    });
    checkpointerPool.on("error", (err) => {
      logger.error(
        { component: "postgresCheckpointer", err },
        "Unexpected error on the LangGraph PostgreSQL checkpointer pool"
      );
    });
    checkpointer = new PostgresSaver(checkpointerPool);
  } else {
    checkpointer = PostgresSaver.fromConnString(databaseUrl);
  }

  await checkpointer.setup();

  return checkpointer;
}
