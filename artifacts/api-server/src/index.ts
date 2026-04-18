import { createServer } from "http";
import { WebSocketServer } from "ws";
import app from "./app";
import { handleMediaStream } from "./voxa/realtime-bridge";
import { ensureSchema } from "./voxa/db";
import { logger } from "./lib/logger";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const httpServer = createServer(app);

// WebSocket server (noServer mode — we route upgrades manually)
const wss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (req, socket, head) => {
  const url = req.url ?? "";
  if (url === "/api/media-stream") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleMediaStream(ws);
    });
  } else {
    socket.destroy();
  }
});

httpServer.on("error", (err) => {
  logger.error({ err }, "Server error");
  process.exit(1);
});

httpServer.listen(port, () => {
  logger.info({ port }, "Server listening");
  // Create Supabase tables if they don't exist yet
  ensureSchema().catch((err) =>
    logger.error({ err }, "Failed to ensure DB schema"),
  );
});
