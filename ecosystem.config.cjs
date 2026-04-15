module.exports = {
  apps: [
    {
      name: 'wallet-agentic-scheduler',
      script: 'src/index.ts',
      args: '--scheduler',
      cwd: 'C:\\Users\\Jovan Lomoljo\\Wallet Agentic',
      interpreter: 'node',
      interpreter_args: '--import tsx/esm',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
