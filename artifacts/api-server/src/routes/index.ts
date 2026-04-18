import { Router, type IRouter } from "express";
import healthRouter from "./health";
import twilioRouter from "./twilio";

const router: IRouter = Router();

router.use(healthRouter);
router.use(twilioRouter);

export default router;
