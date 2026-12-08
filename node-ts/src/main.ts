import { createApp, createStore } from './app.ts';
import { loadConfig } from './config.ts';

const cfg = loadConfig();
const store = await createStore(cfg);
const { server } = createApp(store, { admin: cfg.admin, log: process.env.LOG_REQUESTS ? (l) => console.log(l) : undefined });
server.listen(cfg.port, () => {
  console.log(`PremiumPay API on :${cfg.port}  backend=${store.name}  settlement=${store.settlementMode}  udfs=${!!store.serverLogic}`);
});
const shutdown = async () => {
  server.close();
  await store.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
