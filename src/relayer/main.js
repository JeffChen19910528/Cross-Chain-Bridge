import "dotenv/config";
import { loadConfig } from "../config.js";
import { consoleLogger as logger, errorText } from "../log.js";
import { createLanes } from "./create.js";

const SHUTDOWN_GRACE_MS = 15_000;

async function main() {
  const { lanes, close } = await createLanes(loadConfig(), logger);
  const controller = new AbortController();

  for (const signalName of ["SIGINT", "SIGTERM"]) {
    process.on(signalName, () => {
      if (controller.signal.aborted) process.exit(1);
      logger.info("Shutting down relayer after the in-flight batch (repeat to force)...");
      controller.abort();
      setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
    });
  }

  logger.info("Relayer is listening for messages... (Press Ctrl+C to exit)");
  await Promise.all(lanes.map((lane) => lane.run(controller.signal)));
  close();
}

main().catch((error) => {
  logger.error(errorText(error));
  process.exit(1);
});
