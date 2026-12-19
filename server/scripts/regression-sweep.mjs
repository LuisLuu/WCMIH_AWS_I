import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');

const SUITES = [
  'test-wcm30-quota.mjs',
  'test-wcm30-release.mjs',
  'test-wcm30-execution.mjs',
  'test-wcm40-route.mjs',
  'test-wcm40-formatter.mjs',
  'test-wcm52-models.mjs',
  'test-wcm53-failover.mjs',
  'test-wcm54-storage.mjs',
  'test-wcm56-summary.mjs',
  'test-wcm63-production-guards.mjs',
  'tests/test-wcm62-http.mjs',
  'tests/test-wcm62-provider-priority.mjs',
  'tests/test-wcm69-quota-gating.mjs',
  'tests/test-wcm72-stream-hardening.mjs',
  'tests/test-wcm73-keyring-hardening.mjs',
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
