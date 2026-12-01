import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "./config.js";
import { connectDatabase } from "./db.js";
import { ensureIndexes } from "./indexes.js";
import { createAuth } from "./auth.js";
import { createObjectStore } from "./storage.js";
import { createApp } from "./app.js";
import { assignExpenseCompanies } from "./expense-companies.js";
import { stackReminderNotifications } from "./notification-stacks.js";
import { backfillFileTexts } from "./file-text.js";
import { fileStoreFor } from "./routes/files.js";
import { attachRealtime, stopRealtime } from "./collaboration.js";
import { createFinder, finderEnabled } from "./sales/finder/runner.js";
import { createReachWorker } from "./sales/reach/worker.js";
import { createMailSync, mailSyncEnabled } from "./sales/channels/email/sync.js";
import { migrateSalesLeads } from "./sales/migration.js";
import { autopilotEnabled, createAutopilot } from "./sales/autopilot/runner.js";
import { createSendQueue, sendQueueEnabled } from "./sales/channels/send-queue.js";

const envFile = [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../../.env")].find(existsSync);
if (envFile) process.loadEnvFile(envFile);
const config = loadConfig();
const database = await connectDatabase(config);
await ensureIndexes(database.db);
const auth = createAuth(database.native, config);
const store = createObjectStore(config);
const { app, resolveActor, localStore } = createApp(database, config, auth, store);
const server = createServer(app);
// The web proxy reuses idle keep-alive sockets; the default 5s server keep-alive can close one first, surfacing as ECONNRESET/HTTP 500.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
attachRealtime(server, database, resolveActor, config.APP_ORIGIN, config.APP_MODE === "local" && config.ALLOW_DEV_AUTH);
server.listen(config.PORT, () => console.info(JSON.stringify({ level: "info", event: "api.started", port: config.PORT, mode: config.APP_MODE, transactions: database.transactions, storage: store.kind })));
// Files uploaded before their text was read (or while reading was busy) are read once in the background after startup.
setTimeout(() => void backfillFileTexts(database.db, (file) => fileStoreFor(file, store, localStore)).then((read) => { if (read) console.info(JSON.stringify({ level: "info", event: "file_text.backfill", read })); }, (error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "file_text.backfill_failed", message: error instanceof Error ? error.message : String(error) }))), 5_000).unref();
// Older deal records (from before Sales) get the Sales names and do-not-contact match keys once, in the background: a deploy runs no
// migration step, and the run is safe to repeat (it changes nothing the second time). npm run migrate does the same by hand.
// A reminder's rings from before they stacked become one inbox row per person (safe to repeat; nothing to do once each has one).
setTimeout(() => void stackReminderNotifications(database).then((folded) => { if (folded) console.info(JSON.stringify({ level: "info", event: "notifications.stacked", folded })); }, (error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "notifications.stack_failed", message: error instanceof Error ? error.message : String(error) }))), 5_000).unref();
// Expenses saved before companies existed are grouped by their "Paid to" (safe to repeat; nothing to do once all have one).
setTimeout(() => void assignExpenseCompanies(database.db).then((assigned) => { if (assigned) console.info(JSON.stringify({ level: "info", event: "expense_companies.assigned", assigned })); }, (error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "expense_companies.assign_failed", message: error instanceof Error ? error.message : String(error) }))), 4_000).unref();
setTimeout(() => void migrateSalesLeads(database.db, { whenChanged: true }).then((result) => { if (Object.values(result).some(Boolean)) console.info(JSON.stringify({ level: "info", event: "sales.migration", ...result })); }, (error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "sales.migration_failed", message: error instanceof Error ? error.message : String(error) }))), 3_000).unref();
// The built-in lead finder works queued find-leads and enrich runs in the background (SALES_FINDER=on, never under tests); a workspace
// without a company-search key keeps its runs queued. On shutdown a run in progress goes back to the queue.
const finder = finderEnabled(config) ? createFinder({ database, env: config }) : undefined;
if (finder) setTimeout(() => finder.start(), 5_000).unref();
// Next to it, the reach worker scans new leads for the ways to reach them (their own pages, their YouTube channel) and checks each new
// email address against the page it came from (read-only reads; it adds routes, never sends).
const reachWorker = finderEnabled(config) ? createReachWorker({ database, env: config }) : undefined;
if (reachWorker) setTimeout(() => reachWorker.start(), 20_000).unref();
// Connected mailboxes are read every few minutes and replies from leads filed on them (SALES_MAIL_SYNC=on, never under tests); read-only.
const mailSync = mailSyncEnabled(config) ? createMailSync({ database, env: config }) : undefined;
if (mailSync) setTimeout(() => mailSync.start(), 5_000).unref();
// The sales autopilot (SALES_AUTOPILOT=on, never under tests): each venture that switched it on gets a pass every minute, under a lease so
// two API processes never work the same venture. The send queue sends approved emails, spaced and inside the caps, in the same process.
const autopilot = autopilotEnabled(config) ? createAutopilot({ database, env: config }) : undefined;
if (autopilot) setTimeout(() => autopilot.start(), 5_000).unref();
const sendQueue = sendQueueEnabled(config) ? createSendQueue({ database, env: config }) : undefined;
if (sendQueue) setTimeout(() => sendQueue.start(), 5_000).unref();
async function shutdown() { await Promise.all([finder?.stop(), reachWorker?.stop(), mailSync?.stop(), autopilot?.stop(), sendQueue?.stop()]); stopRealtime(database); server.close(); await database.client.close(); }
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
