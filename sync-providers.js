// Classic script. Resolve CreelState lazily because the state backend loads
// after the harness and may be absent in S3-only environments.
const SyncProviders = (() => {
  const s3 = {
    isConfigured: cfg => _s3Configured(cfg),
    reset() {}, // Each PUT is final.
    transport: cfg => ({
      get: key => _s3Get(cfg, key),
      put: (key, body, contentType) => _s3Put(cfg, key, body, contentType),
      head: key => _s3Head(cfg, key),
      commit: async () => null,
    }),
  };
  const providers = new Map([
    ['s3', s3],
    ['github', {
      isConfigured: () => !!globalThis.CreelState?.isConfigured(),
      reset: () => CreelState.reset(),
      transport: cfg => CreelState.transport(cfg),
    }],
  ]);

  function config() {
    if (globalThis.CreelState?.isActive?.()) return CreelState.syncConfig();
    const cfg = _loadS3Cfg();
    return cfg ? { backend: 's3', ...cfg } : null;
  }

  function resolve(cfg) {
    // Only legacy S3 settings omit the backend tag.
    const provider = providers.get(cfg?.backend === undefined ? 's3' : cfg.backend);
    if (!provider) throw new Error('Unsupported sync backend: ' + cfg.backend);
    return provider;
  }

  return { config, resolve };
})();
