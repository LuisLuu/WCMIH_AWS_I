import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_RDS_CA_PATH,
  buildDbSslConfig
} from "../src/config/dbSsl.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

await test("server/Dockerfile bundles AWS global RDS CA cert at /etc/ssl/certs/rds-global-bundle.pem", () => {
  const dockerfile = fs.readFileSync(path.join(serverRoot, "Dockerfile"), "utf8");
  assert.match(
    dockerfile,
    /https:\/\/truststore\.pki\.rds\.amazonaws\.com\/global\/global-bundle\.pem/
  );
  assert.match(dockerfile, /\/etc\/ssl\/certs\/rds-global-bundle\.pem/);
});

await test("docker-compose.prod.yml and .env.prod.example set DATABASE_SSL_CA default", () => {
  const prodCompose = fs.readFileSync(
    path.join(repoRoot, "docker-compose.prod.yml"),
    "utf8"
  );
  assert.match(
    prodCompose,
    /DATABASE_SSL_CA:\s*\$\{DATABASE_SSL_CA:-\/etc\/ssl\/certs\/rds-global-bundle\.pem\}/
  );

  const prodEnvExample = fs.readFileSync(
    path.join(repoRoot, ".env.prod.example"),
    "utf8"
  );
  assert.match(
    prodEnvExample,
    /^DATABASE_SSL_CA=\/etc\/ssl\/certs\/rds-global-bundle\.pem$/m
  );
  assert.match(prodEnvExample, /^#\s*DATABASE_SSL_REJECT_UNAUTHORIZED=false$/m);
});

await test("buildDbSslConfig enforces strict rejectUnauthorized=true with zero warnings when DATABASE_SSL=true and DATABASE_SSL_CA is set", () => {
  const fakePem = "-----BEGIN CERTIFICATE-----\nAWS_RDS_GLOBAL_CA\n-----END CERTIFICATE-----";
  const warnings = [];

  const ssl = buildDbSslConfig(
    {
      DATABASE_SSL: "true",
      DATABASE_SSL_CA: DEFAULT_RDS_CA_PATH
    },
    {
      readFileSync: () => fakePem,
      warn: (msg) => warnings.push(msg)
    }
  );

  assert.deepEqual(ssl, { rejectUnauthorized: true, ca: fakePem });
  assert.deepEqual(warnings, []);
});

await test("buildDbSslConfig fails loudly on unreadable or invalid DATABASE_SSL_CA file", () => {
  assert.throws(
    () =>
      buildDbSslConfig(
        { DATABASE_SSL: "true", DATABASE_SSL_CA: "/nonexistent/rds.pem" },
        {
          readFileSync: () => {
            throw new Error("ENOENT: no such file or directory");
          }
        }
      ),
    /Failed to read DATABASE_SSL_CA/
  );

  assert.throws(
    () =>
      buildDbSslConfig(
        { DATABASE_SSL: "true", DATABASE_SSL_CA: "/tmp/empty.pem" },
        { readFileSync: () => "not-a-cert" }
      ),
    /does not contain a valid PEM certificate/
  );
});

await test("telemetry_logs parent table defines composite PRIMARY KEY (id, created_at) inherited by y2026 and y2027 partitions", () => {
  const sql004 = fs.readFileSync(
    path.join(serverRoot, "src/db/migrations/004_telemetry_and_rollup_cache.sql"),
    "utf8"
  );
  const sql010 = fs.readFileSync(
    path.join(serverRoot, "src/db/migrations/010_telemetry_ttft_and_y2027.sql"),
    "utf8"
  );

  assert.match(sql004, /CREATE TABLE IF NOT EXISTS telemetry_logs\s*\(/i);
  assert.match(sql004, /PRIMARY KEY\s*\(\s*id\s*,\s*created_at\s*\)/i);
  assert.match(sql004, /PARTITION BY RANGE\s*\(\s*created_at\s*\)/i);
  assert.match(sql004, /telemetry_logs_y2026\s+PARTITION OF\s+telemetry_logs/i);
  assert.match(sql010, /telemetry_logs_y2027\s+PARTITION OF\s+telemetry_logs/i);
});

console.log(`\nSUCCESS: ${passed}/${total} WCM-104 RDS TLS and telemetry PK audit tests passed`);
