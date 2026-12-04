import express from "express";
import {
  getSales,
  getSale,
  createSale,
  createBatchSales,
  updateSale,
  deleteSale,
  getSaleLogs,
} from "../controllers/saleController.js";
import { exportSales } from "../controllers/exportController.js";

const router = express.Router();

router.get("/export", exportSales);
router.post("/batch", createBatchSales);
router.route("/").get(getSales).post(createSale);
router.get("/:id/logs", getSaleLogs);
router.route("/:id").get(getSale).put(updateSale).delete(deleteSale);

export default router;