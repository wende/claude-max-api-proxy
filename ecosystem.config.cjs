module.exports = {
  apps: [
    {
      name: "claude-proxy",
      script: "dist/server/standalone.js",
      interpreter: "node",
      env: {
        MAX_CONCURRENT_SUBPROCESSES: "16",
        SLOT_WAIT_TIMEOUT_MS: "60000",
        SLOT_QUEUE_MAX_DEPTH: "20",
      },
    },
  ],
};
