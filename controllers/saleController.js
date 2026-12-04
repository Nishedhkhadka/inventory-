import Sale from "../models/Sale.js";
import Product from "../models/Product.js";
import AuditLog from "../models/AuditLog.js";
import mongoose from "mongoose";
import { reconcileStockForSale } from "../services/inventoryService.js";

// Helper to log audit actions safely
async function logAudit({ entityId, orderId, action, changes, performedBy = "System", session = null }) {
  try {
    const logData = {
      entityType: "Sale",
      entityId,
      orderId,
      action,
      changes,
      performedBy,
    };
    if (session) {
      await AuditLog.create([logData], { session });
    } else {
      await AuditLog.create(logData);
    }
  } catch (err) {
    console.error("Failed to write audit log:", err);
  }
}

/*
 * GET /api/sales
 */
export const getSales = async (req, res) => {
  try {
    const {
      search,
      status,
      from,
      to,
      page = 1,
      limit = 20,
    } = req.query;

    const filter = {};

    if (status) {
      filter.status = status;
    }

    if (req.query.date) {
      const start = new Date(req.query.date);
      start.setHours(0, 0, 0, 0);

      const end = new Date(req.query.date);
      end.setHours(23, 59, 59, 999);

      filter.orderDate = {
        $gte: start,
        $lte: end,
      };
    } else if (from || to) {
      filter.orderDate = {};

      if (from) {
        filter.orderDate.$gte = new Date(from);
      }

      if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);

        filter.orderDate.$lte = end;
      }
    }

    if (search) {
      const rx = {
        $regex: search,
        $options: "i",
      };

      const matchingProducts = await Product.find(
        {
          name: rx,
        },
        "_id"
      );

      filter.$or = [
        { orderId: rx },
        { billNo: rx },
        { pointOfContact: rx },
        { customerPhone: rx },
        { deliveryPartner: rx },
        { color: rx },
        {
          product: {
            $in: matchingProducts.map((p) => p._id),
          },
        },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);

    const [sales, total] = await Promise.all([
      Sale.find(filter)
        .populate(
          "product",
          "name sku type retailPrice currentStock colors locationStocks"
        )
        .populate("location", "name isDefault")
        .sort({
          orderDate: -1,
        })
        .skip(skip)
        .limit(Number(limit)),

      Sale.countDocuments(filter),
    ]);

    res.json({
      data: sales,
      total,
      page: Number(page),
      pages: Math.ceil(total / Number(limit)),
    });
  } catch (err) {
    res.status(500).json({
      message: err.message,
    });
  }
};

/*
 * GET /api/sales/:id
 */
export const getSale = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id)
      .populate("product", "name sku type retailPrice currentStock colors locationStocks")
      .populate("location", "name isDefault");

    if (!sale) {
      return res.status(404).json({ message: "Sale order not found" });
    }

    res.json(sale);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/*
 * GET /api/sales/:id/logs
 */
export const getSaleLogs = async (req, res) => {
  try {
    const targetSale = await Sale.findById(req.params.id).select("orderId");

    if (!targetSale || !targetSale.orderId) {
      const logs = await AuditLog.find({ entityId: req.params.id }).sort({ createdAt: -1 });
      return res.json(logs);
    }

    const baseOrderId = targetSale.orderId.split("-line-")[0];
    const escapedBase = baseOrderId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const orderGroupRegex = new RegExp(`^${escapedBase}(-line-\\d+)?$`);

    const groupSales = await Sale.find({ orderId: orderGroupRegex }).select("_id");
    const groupSaleIds = groupSales.map((s) => s._id);

    const logs = await AuditLog.find({
      $or: [
        { entityId: { $in: groupSaleIds.length ? groupSaleIds : [req.params.id] } },
        { orderId: orderGroupRegex },
      ],
    }).sort({ createdAt: -1 });

    res.json(logs);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/*
 * POST /api/sales
 */
export const createSale = async (req, res) => {
  try {
    const product = await Product.findById(req.body.product);

    if (!product) {
      return res.status(400).json({
        message: "Product not found",
      });
    }

    const data = {
      ...req.body,
      billNo:
        req.body.billNo === undefined ||
        req.body.billNo === null ||
        String(req.body.billNo).trim() === ""
          ? null
          : String(req.body.billNo).trim(),
    };

    const sale = await Sale.create(data);

    await reconcileStockForSale({
      productId: sale.product,
      oldStatus: null,
      oldLocationId: null,
      newStatus: sale.status,
      newQuantity: sale.quantity,
      newColor: sale.color || null,
      newLocationId: sale.location || null,
    });

    await logAudit({
      entityId: sale._id,
      orderId: sale.orderId,
      action: "CREATE",
      changes: `Created sale line for product ${product.name} (Qty: ${sale.quantity}, Status: ${sale.status})`,
      performedBy: req.user?.username || "System",
    });

    const populated = await sale.populate(
      "product",
      "name sku type retailPrice currentStock colors locationStocks"
    );

    res.status(201).json(populated);
  } catch (err) {
    console.error("createSale error:", err);
    res.status(400).json({
      message: err.message,
    });
  }
};

/*
 * POST /api/sales/batch
 */
export const createBatchSales = async (req, res) => {
  let session = null;
  let useTransaction = false;

  try {
    const { lines, shared } = req.body;

    if (!Array.isArray(lines) || lines.length === 0) {
      return res.status(400).json({ message: "No order lines provided" });
    }

    const productIds = [...new Set(lines.map((l) => l.product).filter(Boolean))];
    const products = await Product.find({ _id: { $in: productIds } }).select(
      "_id name sku type retailPrice currentStock colors locationStocks",
    );
    const productMap = new Map(products.map((p) => [p._id.toString(), p]));

    for (const line of lines) {
      if (!productMap.has(String(line.product))) {
        return res
          .status(400)
          .json({ message: `Product not found: ${line.product}` });
      }
    }

    const normalizedBillNo =
      shared?.billNo === undefined ||
      shared?.billNo === null ||
      String(shared.billNo).trim() === ""
        ? null
        : String(shared.billNo).trim();

    try {
      session = await mongoose.startSession();
      session.startTransaction();
      useTransaction = true;
    } catch {
      session = null;
      useTransaction = false;
    }

    const docsToInsert = lines.map((line) => ({
      ...shared,
      ...line,
      billNo:
        line.billNo !== undefined
          ? line.billNo === null || String(line.billNo).trim() === ""
            ? null
            : String(line.billNo).trim()
          : normalizedBillNo,
    }));

    const insertedSales = await Sale.insertMany(docsToInsert, {
      ...(useTransaction && session ? { session } : {}),
    });

    for (const sale of insertedSales) {
      await reconcileStockForSale({
        productId: sale.product,
        oldStatus: null,
        oldLocationId: null,
        newStatus: sale.status,
        newQuantity: sale.quantity,
        newColor: sale.color || null,
        newLocationId: sale.location || null,
        session: useTransaction ? session : null,
      });
    }

    const auditEntries = insertedSales.map((sale) => {
      const prod = productMap.get(sale.product.toString());
      return {
        entityType: "Sale",
        entityId: sale._id,
        orderId: sale.orderId,
        action: "CREATE",
        changes: `Batch order line created for ${prod?.name || sale.product} (Qty: ${sale.quantity})`,
        performedBy: req.user?.username || "System",
      };
    });

    if (auditEntries.length > 0) {
      await AuditLog.insertMany(auditEntries, {
        ...(useTransaction && session ? { session } : {}),
      });
    }

    if (useTransaction && session) {
      await session.commitTransaction();
      session.endSession();
    }

    const createdIds = insertedSales.map((s) => s._id);
    const populatedSales = await Sale.find({ _id: { $in: createdIds } })
      .populate(
        "product",
        "name sku type retailPrice currentStock colors locationStocks",
      )
      .populate("location", "name isDefault");

    const orderMap = new Map(
      createdIds.map((id, idx) => [id.toString(), idx]),
    );
    populatedSales.sort(
      (a, b) => (orderMap.get(a._id.toString()) ?? 0) - (orderMap.get(b._id.toString()) ?? 0),
    );

    res.status(201).json(populatedSales);
  } catch (err) {
    if (useTransaction && session) {
      await session.abortTransaction().catch(() => {});
      session.endSession();
    }
    console.error("createBatchSales error:", err);
    res.status(400).json({ message: err.message });
  }
};

/*
 * PUT /api/sales/:id
 */
export const updateSale = async (req, res) => {
  try {
    const existing = await Sale.findById(req.params.id);

    if (!existing) {
      return res.status(404).json({
        message: "Sale not found",
      });
    }

    const oldStatus = existing.status;
    const oldQuantity = existing.quantity;
    const oldColor = existing.color || null;
    const oldLocationId = existing.location ? existing.location.toString() : null;
    const oldProductId = existing.product.toString();

    const updateData = { ...req.body };

    if (Object.prototype.hasOwnProperty.call(req.body, "billNo")) {
      if (
        updateData.billNo === null ||
        String(updateData.billNo).trim() === ""
      ) {
        updateData.billNo = null;
      } else {
        updateData.billNo = String(updateData.billNo).trim();
      }
    }

    delete updateData.billIssued;
    delete updateData.billIssuedAt;

    const nextProductId = updateData.product
      ? updateData.product.toString()
      : oldProductId;

    let oldProductName = oldProductId;
    let newProductName = nextProductId;

    if (nextProductId !== oldProductId) {
      const products = await Product.find({
        _id: { $in: [oldProductId, nextProductId] },
      }).select("_id name");
      const productNameMap = new Map(
        products.map((p) => [p._id.toString(), p.name]),
      );
      oldProductName = productNameMap.get(oldProductId) || oldProductId;
      newProductName = productNameMap.get(nextProductId) || nextProductId;
    }

    // --- DETAILED FIELD-BY-FIELD COMPARISON FOR AUDIT LOGS ---
    const changeSummary = [];

    if (nextProductId !== oldProductId) {
      changeSummary.push(`Product: "${oldProductName}" → "${newProductName}"`);
    }
    if (updateData.status !== undefined && updateData.status !== existing.status) {
      changeSummary.push(`Status: "${existing.status}" → "${updateData.status}"`);
    }
    if (updateData.paidStatus !== undefined && updateData.paidStatus !== existing.paidStatus) {
      changeSummary.push(`Payment: "${existing.paidStatus || 'COD'}" → "${updateData.paidStatus}"`);
    }
    if (updateData.pointOfContact !== undefined && updateData.pointOfContact !== existing.pointOfContact) {
      changeSummary.push(`Customer: "${existing.pointOfContact || 'None'}" → "${updateData.pointOfContact}"`);
    }
    if (updateData.customerPhone !== undefined && updateData.customerPhone !== existing.customerPhone) {
      changeSummary.push(`Phone: "${existing.customerPhone || 'None'}" → "${updateData.customerPhone}"`);
    }
    if (updateData.quantity !== undefined && Number(updateData.quantity) !== existing.quantity) {
      changeSummary.push(`Qty: ${existing.quantity} → ${updateData.quantity}`);
    }
    if (updateData.unitPrice !== undefined && Number(updateData.unitPrice) !== existing.unitPrice) {
      changeSummary.push(`Price: ${existing.unitPrice} → ${updateData.unitPrice}`);
    }
    if (updateData.deliveryPartner !== undefined && updateData.deliveryPartner !== existing.deliveryPartner) {
      changeSummary.push(`Courier: "${existing.deliveryPartner || 'None'}" → "${updateData.deliveryPartner}"`);
    }
    if (updateData.deliveryFeeCharged !== undefined && Number(updateData.deliveryFeeCharged) !== Number(existing.deliveryFeeCharged || 0)) {
      changeSummary.push(`Delivery Fee: ${existing.deliveryFeeCharged || 0} → ${updateData.deliveryFeeCharged}`);
    }
    if (updateData.notes !== undefined && updateData.notes !== existing.notes) {
      changeSummary.push(`Notes: "${existing.notes || ''}" → "${updateData.notes}"`);
    }
    if (updateData.billNo !== undefined && updateData.billNo !== existing.billNo) {
      changeSummary.push(`Bill No: "${existing.billNo || 'None'}" → "${updateData.billNo}"`);
    }

    Object.assign(existing, updateData);
    await existing.save();

    const newProductId = existing.product.toString();
    const newColor = existing.color || null;
    const newLocationId = existing.location ? existing.location.toString() : null;

    if (oldProductId !== newProductId) {
      await reconcileStockForSale({
        productId: oldProductId,
        oldStatus,
        oldQuantity,
        oldColor,
        oldLocationId,
        newStatus: null,
        newQuantity: 0,
      });

      await reconcileStockForSale({
        productId: newProductId,
        oldStatus: null,
        oldQuantity: 0,
        newStatus: existing.status,
        newQuantity: existing.quantity,
        newColor,
        newLocationId,
      });
    } else {
      await reconcileStockForSale({
        productId: newProductId,
        oldStatus,
        oldQuantity,
        oldColor,
        oldLocationId,
        newStatus: existing.status,
        newQuantity: existing.quantity,
        newColor,
        newLocationId,
      });
    }

    // Determine Action label
    let actionType = "UPDATE";
    if (updateData.status && updateData.status !== oldStatus) {
      actionType = "STATUS_CHANGE";
    }

    // Record Audit Log only if actual changes occurred
    if (changeSummary.length > 0) {
      await logAudit({
        entityId: existing._id,
        orderId: existing.orderId,
        action: actionType,
        changes: changeSummary.join(" | "),
        performedBy: req.user?.username || "System",
      });
    }

    const populated = await existing.populate(
      "product",
      "name sku type retailPrice currentStock colors locationStocks"
    );

    res.json(populated);
  } catch (err) {
    console.error("updateSale error:", err);
    res.status(400).json({
      message: err.message,
    });
  }
};

/*
 * DELETE /api/sales/:id
 */
export const deleteSale = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id);

    if (!sale) {
      return res.status(404).json({
        message: "Sale not found",
      });
    }

    await reconcileStockForSale({
      productId: sale.product,
      oldStatus: sale.status,
      oldQuantity: sale.quantity,
      oldColor: sale.color || null,
      oldLocationId: sale.location || null,
      newStatus: null,
      newQuantity: 0,
    });

    await logAudit({
      entityId: sale._id,
      orderId: sale.orderId,
      action: "DELETE",
      changes: `Deleted sale order line (Status was: ${sale.status}, Qty: ${sale.quantity})`,
      performedBy: req.user?.username || "System",
    });

    await sale.deleteOne();

    res.json({
      message: "Sale deleted",
    });
  } catch (err) {
    console.error("deleteSale error:", err);
    res.status(500).json({
      message: err.message,
    });
  }
};