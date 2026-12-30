export function isProductionSeedAllowed(env = process.env, argv = process.argv) {
  if (env.NODE_ENV !== 'production') {
    return true;
  }

  const allowFlag = String(env.ALLOW_PROD_SEED || '').trim().toLowerCase() === 'true';
  const hasForceArg = Array.isArray(argv) && argv.includes('--force');
  return allowFlag || hasForceArg;
}

export function assertSeedAllowed(env = process.env, argv = process.argv) {
  if (!isProductionSeedAllowed(env, argv)) {
    throw new Error(
      'Refusing to run seed.js in NODE_ENV=production (seed deletes legacy telemetry rows and inserts demo data). Pass --force or set ALLOW_PROD_SEED=true to override explicitly.'
    );
  }
}
