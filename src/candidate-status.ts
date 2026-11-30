import plugin from '../package.json' with { type: 'json' };

/** Release intent only. Host runtime state is read separately from its trusted port. */
export const FISHBRAIN_CANDIDATE = Object.freeze({
  packageVersion: plugin.version,
  target: '0.4',
  batch: '0.4-integration',
  kind: 'RELEASE_INTENT',
  releaseChannel: 'development',
  readiness: 'NOT_READY',
  deployment: 'NOT_DEPLOYED',
  capabilities: 'RUNTIME_REPORTED',
  acceptanceSource: 'external-receipt-index',
});
