import { Router, type IRouter } from "express";
import { logger } from "../lib/logger";

const router: IRouter = Router();

/**
 * Return the WebSocket URL for the media stream.
 * Prefers PUBLIC_URL env var, then falls back to Replit's domain.
 */
function getStreamUrl(): string {
  const base =
    process.env["PUBLIC_URL"] ??
    (process.env["REPLIT_DEV_DOMAIN"]
      ? `https://${process.env["REPLIT_DEV_DOMAIN"]}`
      : null);

  if (!base) {
    throw new Error(
      "Cannot determine public URL. Set PUBLIC_URL or run on Replit.",
    );
  }

  // Convert https:// → wss:// (or http:// → ws://)
  const wsBase = base.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
  return `${wsBase}/api/media-stream`;
}

/**
 * POST /api/incoming-call
 * Twilio hits this when someone calls your number.
 * We respond with TwiML that opens a Media Stream back to our server.
 */
router.post("/incoming-call", (req, res) => {
  let streamUrl: string;
  try {
    streamUrl = getStreamUrl();
  } catch (err) {
    logger.error({ err }, "[Twilio] Could not determine stream URL");
    res.status(500).send("Configuration error");
    return;
  }

  req.log.info({ streamUrl }, "[Twilio] Incoming call — opening media stream");

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${streamUrl}" />
  </Connect>
</Response>`;

  res.type("text/xml").send(twiml);
});

export default router;
