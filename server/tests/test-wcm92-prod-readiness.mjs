import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildAllowedOrigins,
  createCorsOptions,
  isOriginAllowed,
  normalizeOrigin,
} from '../src/config/proxyCors.js';
import { buildDbSslConfig, buildPoolConfig } from '../src/config/dbSsl.js';
import { assertSeedAllowed, isProductionSeedAllowed } from '../src/db/seedGuard.js';
import { resolveApiUrl } from '../../client/src/services/api.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serverRoot, '..');

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

function checkCorsOrigin(corsOptions, origin) {
  let resultErr = null;
  let resultAllowed = false;
  corsOptions.origin(origin, (err, allowed) => {
    resultErr = err;
    resultAllowed = Boolean(allowed);
  });
  return { err: resultErr, allowed: resultAllowed };
}

await test('server/index.js sets trust proxy = 1 and uses createCorsOptions', () => {
  const indexSource = fs.readFileSync(path.join(serverRoot, 'index.js'), 'utf8');
  assert.match(indexSource, /app\.set\(\s*['"]trust proxy['"]\s*,\s*1\s*\)/);
  assert.match(indexSource, /createCorsOptions/);
});

await test('Production CORS drops localhost origins and normalizes trailing slashes', () => {
  const env = {
    NODE_ENV: 'production',
    CLIENT_URL: '  https://App.Example.com///  ',
  };

  assert.equal(normalizeOrigin('https://App.Example.com///'), 'https://app.example.com');

  const origins = buildAllowedOrigins(env);
  assert.deepEqual(origins, ['https://app.example.com']);
  assert.equal(isOriginAllowed('https://app.example.com', origins), true);
  assert.equal(isOriginAllowed('https://app.example.com/', origins), true);
  assert.equal(isOriginAllowed('http://localhost:5173', origins), false);
  assert.equal(isOriginAllowed('http://localhost:5174', origins), false);

  const corsOptions = createCorsOptions(env);
  assert.equal(checkCorsOrigin(corsOptions, 'https://app.example.com').allowed, true);
  assert.equal(checkCorsOrigin(corsOptions, undefined).allowed, true);

  const rejected5173 = checkCorsOrigin(corsOptions, 'http://localhost:5173');
  assert.equal(rejected5173.allowed, false);
  assert.equal(rejected5173.err?.message, 'CORS_NOT_ALLOWED');

  const rejected5174 = checkCorsOrigin(corsOptions, 'http://localhost:5174');
  assert.equal(rejected5174.allowed, false);
  assert.equal(rejected5174.err?.message, 'CORS_NOT_ALLOWED');
});

await test('Development CORS keeps localhost dev origins alongside normalized CLIENT_URL', () => {
  const origins = buildAllowedOrigins({
    NODE_ENV: 'development',
    CLIENT_URL: 'http://localhost:5174/',
  });

  assert.deepEqual(origins, [
    'http://localhost:5174',
    'http://localhost:5173',
  ]);
});

await test('DATABASE_SSL unset or false leaves local Postgres config untouched (no ssl key)', () => {
  assert.equal(buildDbSslConfig({}), undefined);
  assert.equal(buildDbSslConfig({ DATABASE_SSL: 'false' }), undefined);
  assert.equal(buildDbSslConfig({ DATABASE_SSL: '0' }), undefined);

  const localPoolConfig = buildPoolConfig(
    { DATABASE_URL: 'postgresql://postgres:pass@localhost:5432/project_v' },
    { max: 20 }
  );
  assert.equal('ssl' in localPoolConfig, false);
  assert.equal(localPoolConfig.connectionString, 'postgresql://postgres:pass@localhost:5432/project_v');
  assert.equal(localPoolConfig.max, 20);
});

await test('DATABASE_SSL=true builds strict SSL config by default and supports CA file path', () => {
  assert.deepEqual(buildDbSslConfig({ DATABASE_SSL: 'true' }), {
    rejectUnauthorized: true,
  });

  const fakePem = '-----BEGIN CERTIFICATE-----\nFAKE_RDS_CA\n-----END CERTIFICATE-----';
  let requestedPath = null;
  const sslWithCa = buildDbSslConfig(
    {
      DATABASE_SSL: 'true',
      DATABASE_SSL_CA: '/etc/ssl/certs/rds-global-bundle.pem',
    },
    {
      readFileSync: (filePath, encoding) => {
        requestedPath = `${filePath}:${encoding}`;
        return fakePem;
      },
    }
  );

  assert.equal(requestedPath, '/etc/ssl/certs/rds-global-bundle.pem:utf8');
  assert.deepEqual(sslWithCa, {
    rejectUnauthorized: true,
    ca: fakePem,
  });

  const prodPoolConfig = buildPoolConfig({
    DATABASE_URL: 'postgresql://postgres:pass@rds.example.com:5432/project_v',
    DATABASE_SSL: 'true',
  });
  assert.deepEqual(prodPoolConfig.ssl, { rejectUnauthorized: true });
});

await test('DATABASE_SSL=true supports DATABASE_SSL_REJECT_UNAUTHORIZED=false fallback with warning', () => {
  const warnings = [];
  const ssl = buildDbSslConfig(
    {
      DATABASE_SSL: 'true',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
    },
    {
      warn: (msg) => warnings.push(msg),
    }
  );

  assert.deepEqual(ssl, { rejectUnauthorized: false });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /DATABASE_SSL_REJECT_UNAUTHORIZED=false/);
});

await test('postgresCheckpointer wires shared RDS SSL config and keeps non-SSL fallback', () => {
  const checkpointerSource = fs.readFileSync(
    path.join(serverRoot, 'src/agents/postgresCheckpointer.js'),
    'utf8'
  );
  assert.match(checkpointerSource, /buildDbSslConfig/);
  assert.match(checkpointerSource, /new PostgresSaver\(/);
  assert.match(checkpointerSource, /PostgresSaver\.fromConnString/);
});

await test('seedGuard blocks NODE_ENV=production unless --force or ALLOW_PROD_SEED=true', () => {
  assert.equal(isProductionSeedAllowed({ NODE_ENV: 'development' }, []), true);
  assert.equal(isProductionSeedAllowed({}, []), true);
  assert.equal(isProductionSeedAllowed({ NODE_ENV: 'production' }, []), false);
  assert.throws(
    () => assertSeedAllowed({ NODE_ENV: 'production' }, ['node', 'seed.js']),
    /Refusing to run seed\.js in NODE_ENV=production/
  );

  assert.equal(
    isProductionSeedAllowed({ NODE_ENV: 'production' }, ['node', 'seed.js', '--force']),
    true
  );
  assert.equal(
    isProductionSeedAllowed({ NODE_ENV: 'production', ALLOW_PROD_SEED: 'true' }, ['node', 'seed.js']),
    true
  );
});

await test('Running src/db/seed.js in NODE_ENV=production exits non-zero without touching DB', () => {
  const childEnv = { ...process.env, NODE_ENV: 'production' };
  delete childEnv.ALLOW_PROD_SEED;

  const proc = spawnSync(process.execPath, [path.join(serverRoot, 'src/db/seed.js')], {
    cwd: serverRoot,
    encoding: 'utf8',
    env: childEnv,
  });

  assert.notEqual(proc.status, 0);
  const output = `${proc.stdout || ''}\n${proc.stderr || ''}`;
  assert.match(output, /Refusing to run seed\.js in NODE_ENV=production/);
});

await test('server/Dockerfile keeps WCM-90 ENTRYPOINT and starts API directly without db:migrate or db:seed (WCM-105)', () => {
  const dockerfile = fs.readFileSync(path.join(serverRoot, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /ENTRYPOINT \["\/usr\/local\/bin\/docker-entrypoint\.sh"\]/);
  assert.match(dockerfile, /CMD \["node", "index\.js"\]/);
  assert.equal(/npm run db:migrate/.test(dockerfile), false);
  assert.equal(/npm run db:seed/.test(dockerfile), false);
});

await test('client/src/services/api.js defaults to same-origin in PROD and localhost:3001 in dev', () => {
  assert.equal(resolveApiUrl({ PROD: true }), '');
  assert.equal(resolveApiUrl({ PROD: true, VITE_API_URL: '' }), '');
  assert.equal(resolveApiUrl({ PROD: true, VITE_API_URL: '   ' }), '');
  assert.equal(resolveApiUrl({ PROD: true, VITE_API_URL: '///' }), '');
  assert.equal(
    resolveApiUrl({ PROD: true, VITE_API_URL: 'https://api.example.com///' }),
    'https://api.example.com'
  );

  assert.equal(resolveApiUrl({ PROD: false }), 'http://localhost:3001');
  assert.equal(resolveApiUrl({ PROD: false, VITE_API_URL: '' }), 'http://localhost:3001');
  assert.equal(
    resolveApiUrl({ PROD: false, VITE_API_URL: 'http://localhost:4000/' }),
    'http://localhost:4000'
  );
});

await test('Production Caddyfile, client/Dockerfile.prod, and docker-compose.prod.yml are wired cleanly', () => {
  const caddyfile = fs.readFileSync(path.join(repoRoot, 'Caddyfile'), 'utf8');
  assert.match(caddyfile, /^\{\s*\$APP_DOMAIN::80\s*\}\s*\{|^\{\$APP_DOMAIN::80\}\s*\{/);

  const apiBlockStart = caddyfile.indexOf('handle /api/*');
  const staticBlockStart = caddyfile.indexOf('handle {');
  assert.ok(apiBlockStart !== -1 && staticBlockStart > apiBlockStart);

  const preamble = caddyfile.slice(0, apiBlockStart);
  const apiBlock = caddyfile.slice(apiBlockStart, staticBlockStart);
  const staticBlock = caddyfile.slice(staticBlockStart);

  assert.equal(/\bencode\b/.test(preamble), false);
  assert.equal(/\bencode\b/.test(apiBlock), false);
  assert.match(apiBlock, /reverse_proxy\s+api:3001/);
  assert.match(apiBlock, /flush_interval\s+-1/);
  assert.match(staticBlock, /root\s+\*\s+\/srv/);
  assert.match(staticBlock, /encode\s+zstd\s+gzip/);
  assert.match(staticBlock, /try_files\s+\{path\}\s+\/index\.html/);
  assert.match(staticBlock, /file_server/);

  const clientProdDockerfile = fs.readFileSync(
    path.join(repoRoot, 'client/Dockerfile.prod'),
    'utf8'
  );
  assert.match(clientProdDockerfile, /FROM node:22-alpine AS builder/);
  assert.match(clientProdDockerfile, /FROM caddy:2-alpine/);
  assert.match(clientProdDockerfile, /COPY Caddyfile \/etc\/caddy\/Caddyfile/);
  assert.match(clientProdDockerfile, /COPY --from=builder \/app\/dist \/srv/);

  const prodCompose = fs.readFileSync(
    path.join(repoRoot, 'docker-compose.prod.yml'),
    'utf8'
  );
  assert.match(prodCompose, /NODE_ENV:\s*production/);
  assert.match(prodCompose, /dockerfile:\s*client\/Dockerfile\.prod/);
  assert.match(prodCompose, /context:\s*\./);
  assert.match(prodCompose, /condition:\s*service_completed_successfully/);
  assert.match(prodCompose, /condition:\s*service_healthy/);
  assert.match(prodCompose, /caddy_data:/);
  assert.match(prodCompose, /caddy_config:/);
  // migrate, api, and web all read .env.prod
  const envFileMatches = prodCompose.match(/path:\s*\.env\.prod/g) || [];
  assert.equal(envFileMatches.length, 3);
});

console.log(`\nWCM-92: ${passed}/${total} production readiness tests PASSED`);
