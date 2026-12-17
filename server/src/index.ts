import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { buildApp } from "./app.js";
import { createServices } from "./services.js";

const cfg = loadConfig();
const services = createServices(cfg);
const here = path.dirname(fileURLToPath(import.meta.url));
const app = await buildApp(services, { logger: true, webDist: path.resolve(here, "../../dist") });

app.log.info(
  { extraction: cfg.EXTRACTION_MODE, zohoConfigured: cfg.zohoConfigured, dataDir: cfg.dataDir },
  "CRLV receipts starting (company posting modes are set per company in Admin)",
);
await app.listen({ port: cfg.PORT, host: cfg.HOST });
