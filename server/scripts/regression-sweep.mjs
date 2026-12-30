import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');

const SUITES = [
  'tests/test-wcm30-quota.mjs',
  'tests/test-wcm30-release.mjs',
  'tests/test-wcm30-execution.mjs',
  'tests/test-vault-http.mjs',
  'tests/test-track2-integration.mjs',
  'tests/test-wcm35-graph.mjs',
  'tests/test-wcm40-route.mjs',
  'tests/test-wcm40-formatter.mjs',
  'tests/test-wcm44-sessions.mjs',
  'tests/test-wcm52-models.mjs',
  'tests/test-wcm53-failover.mjs',
  'tests/test-wcm54-storage.mjs',
  'tests/test-wcm56-summary.mjs',
  'tests/test-wcm63-production-guards.mjs',
  'tests/test-wcm62-http.mjs',
  'tests/test-wcm62-provider-priority.mjs',
  'tests/test-wcm69-quota-gating.mjs',
  'tests/test-wcm72-stream-hardening.mjs',
  'tests/test-wcm73-keyring-hardening.mjs',
  'tests/test-wcm77-supervisor-splitting.mjs',
  'tests/test-wcm78-graph-subtasks.mjs',
  'tests/test-wcm79-decision-persistence.mjs',
  'tests/test-wcm81-tier-governance.mjs',
  'tests/test-wcm82-oauth-gate.mjs',
  'tests/test-wcm86-routing-preference.mjs',
  'tests/test-wcm88-uat-blockers.mjs',
  'tests/test-wcm92-prod-readiness.mjs',
  'tests/test-wcm100-102.mjs',
  'tests/test-wcm101-ux-trust.mjs',
  'tests/test-wcm103-hardening.mjs',
  'tests/test-wcm104-tls-and-telemetry.mjs',
  'tests/test-wcm105-logging-and-migrations.mjs',
  'tests/test-wcm109-onboarding-readiness.mjs',
  'tests/test-wcm110-localhost-compat.mjs',
  'tests/test-backend-chat-hardening.mjs',
];

function extractCounts(output) {
  const ratioMatch = output.match(/(\d+)\s*\/\s*(\d+)\s+[^\r\n]*pass/i);
  if (ratioMatch) {
    return { passed: Number(ratioMatch[1]), total: Number(ratioMatch[2]) };
  }
  const passLines = output.match(/^PASS\b/gm);
  if (passLines) {
    return { passed: passLines.length, total: passLines.length };
  }
  return { passed: null, total: null };
}

const results = [];
let failedSuites = 0;

for (const suite of SUITES) {
  const startedAt = Date.now();
  const proc = spawnSync(process.execPath, [suite], {
    cwd: serverRoot,
    encoding: 'utf8',
    env: process.env,
  });
  const durationMs = Date.now() - startedAt;
  const combined = `${proc.stdout || ''}\n${proc.stderr || ''}`;
  const { passed, total } = extractCounts(combined);
  const ok = proc.status === 0;

  if (!ok) {
    failedSuites += 1;
    console.error(`\n[FAIL] ${suite} (exit=${proc.status}, ${durationMs}ms)`);
    console.error(combined.trim());
  } else {
    const countLabel = total != null ? `${passed}/${total}` : 'ok';
    console.log(`[PASS] ${suite} (${countLabel}, ${durationMs}ms)`);
  }

  results.push({ suite, ok, passed, total, durationMs });
}

const totalPassedAssertions = results.reduce((sum, r) => sum + (r.passed || 0), 0);
const totalAssertions = results.reduce((sum, r) => sum + (r.total || 0), 0);
const passedSuites = results.length - failedSuites;

console.log(
  `\nRegression sweep summary: ${passedSuites}/${results.length} suites passed (${totalPassedAssertions}/${totalAssertions} assertions).`
);

if (failedSuites > 0) {
  process.exit(1);
}
