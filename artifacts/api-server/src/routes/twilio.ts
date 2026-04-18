import { Router, type IRouter } from "express";
import { logger } from "../lib/logger";

const router: IRouter = Router();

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

  const wsBase = base
    .replace(/^https:\/\//, "wss://")
    .replace(/^http:\/\//, "ws://");
  return `${wsBase}/api/media-stream`;
}

/**
 * POST /api/incoming-call
 * Twilio hits this when someone calls your number.
 * We pass the caller's phone number as a custom stream parameter
 * so the WebSocket handler can look up their progress.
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

  const from: string = (req.body as Record<string, string>)["From"] ?? "";

  req.log.info({ streamUrl, from }, "[Twilio] Incoming call — opening media stream");

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${streamUrl}">
      <Parameter name="from" value="${from}" />
    </Stream>
  </Connect>
</Response>`;

  res.type("text/xml").send(twiml);
});

export default router;
