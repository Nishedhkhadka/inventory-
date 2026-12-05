import Product from "../models/Product.js";
import Location from "../models/Location.js";

let cachedDefaultLocationId = null;

export function resetDefaultLocationCache(nextLocationId = null) {
  cachedDefaultLocationId = nextLocationId || null;
}

async function getDefaultLocationId(session = null) {
  if (cachedDefaultLocationId) {
    const checkQuery = Location.findById(cachedDefaultLocationId).select("_id isDefault");
    if (session) checkQuery.session(session);
    const existing = await checkQuery;
    if (existing && existing.isDefault) {
      return existing._id;
    }
    cachedDefaultLocationId = null;
  }

  const query = Location.findOne({ isDefault: true }).select("_id");
  if (session) query.session(session);
  const defaultLoc = await query;
  if (defaultLoc) {
    cachedDefaultLocationId = defaultLoc._id;
  }
  return cachedDefaultLocationId;
}

/**
 * Backfills all products without location-specific inventory
 * so that their stock and colour variants reside in the default location.
 */
export async function initializeDefaultLocationStocks() {
  try {
    let defaultLoc = await Location.findOne({ isDefault: true });

    if (!defaultLoc) {
      defaultLoc = await Location.create({
        name: "Main Warehouse",
        isDefault: true,
      });
    }
    cachedDefaultLocationId = defaultLoc._id;

    const products = await Product.find({});

    for (const product of products) {
      let updated = false;

      if (product.colors && product.colors.length > 0) {
        for (const colorObj of product.colors) {
          const exists = (product.locationStocks || []).some(
            (ls) =>
              ls.location &&
              ls.location.toString() === defaultLoc._id.toString() &&
              ls.color === colorObj.name,
          );

          if (!exists) {
            if (!product.locationStocks) product.locationStocks = [];
            product.locationStocks.push({
              location: defaultLoc._id,
              color: colorObj.name,
              stock: Math.max(0, colorObj.stock || 0),
            });
            updated = true;
          }
        }
      } else {
        const exists = (product.locationStocks || []).some(
          (ls) =>
            ls.location &&
            ls.location.toString() === defaultLoc._id.toString() &&
            (!ls.color || ls.color === ""),
        );

        if (!exists) {
          if (!product.locationStocks) product.locationStocks = [];
          product.locationStocks.push({
            location: defaultLoc._id,
            color: "",
            stock: Math.max(0, product.currentStock || 0),
          });
          updated = true;
        }
      }

      if (updated) {
        await product.save();
      }
    }
  } catch (err) {
    console.error("Error initializing default location stocks:", err);
  }
}

async function applyStockDelta(
  productId,
  delta,
  color = null,
  locationId = null,
  session = null,
) {
  if (!delta) return null;

  const colorName = color ? String(color).trim() : "";
  const targetLocationId = locationId || (await getDefaultLocationId(session));

  const query = Product.findById(productId);
  if (session) query.session(session);
  const product = await query;
  if (!product) return null;

  if (colorName && Array.isArray(product.colors)) {
    const colorEntry = product.colors.find((c) => c.name === colorName);
    if (colorEntry) {
      colorEntry.stock = Math.max(0, (colorEntry.stock || 0) + delta);
    }
  }

  product.currentStock = Math.max(0, (product.currentStock || 0) + delta);

  if (targetLocationId) {
    if (!Array.isArray(product.locationStocks)) {
      product.locationStocks = [];
    }

    const locMatchIndex = product.locationStocks.findIndex(
      (ls) =>
        ls.location &&
        ls.location.toString() === targetLocationId.toString() &&
        (ls.color || "") === colorName,
    );

    if (locMatchIndex > -1) {
      const existingStock = product.locationStocks[locMatchIndex].stock || 0;
      product.locationStocks[locMatchIndex].stock = Math.max(
        0,
        existingStock + delta,
      );
    } else {
      product.locationStocks.push({
        location: targetLocationId,
        color: colorName,
        stock: Math.max(0, delta),
      });
    }
  }

  await product.save(session ? { session } : undefined);
  return product;
}

function saleStockEffect(status, quantity) {
  return status === "Returned" ? 0 : -quantity;
}

function purchaseStockEffect(status, quantity, hasProduct) {
  if (!hasProduct) return 0;
  return status === "Delivered" ? quantity : 0;
}

export async function reconcileStockForSale({
  productId,
  oldStatus = null,
  oldQuantity = 0,
  oldColor = null,
  oldLocationId = null,
  newStatus = null,
  newQuantity = 0,
  newColor = null,
  newLocationId = null,
  session = null,
}) {
  const before = oldStatus ? saleStockEffect(oldStatus, oldQuantity) : 0;
  const after = newStatus ? saleStockEffect(newStatus, newQuantity) : 0;

  if (before === 0 && after === 0) return null;

  if (oldColor !== newColor || String(oldLocationId) !== String(newLocationId)) {
    if (before !== 0) {
      await applyStockDelta(productId, -before, oldColor, oldLocationId, session);
    }
    if (after !== 0) {
      await applyStockDelta(productId, after, newColor, newLocationId, session);
    }
    return null;
  }

  const delta = after - before;
  if (delta === 0) return null;
  return applyStockDelta(productId, delta, newColor, newLocationId, session);
}

export async function reconcileStockForPurchase({
  productId,
  oldStatus = null,
  oldQuantity = 0,
  oldColor = null,
  oldLocationId = null,
  oldHasProduct = false,
  newStatus = null,
  newQuantity = 0,
  newColor = null,
  newLocationId = null,
  newHasProduct = false,
  session = null,
}) {
  const before =
    oldStatus && oldHasProduct ? purchaseStockEffect(oldStatus, oldQuantity, true) : 0;
  const after =
    newStatus && newHasProduct ? purchaseStockEffect(newStatus, newQuantity, true) : 0;

  if (before === 0 && after === 0) return null;

  if (oldColor !== newColor || String(oldLocationId) !== String(newLocationId)) {
    if (before !== 0) {
      await applyStockDelta(productId, -before, oldColor, oldLocationId, session);
    }
    if (after !== 0) {
      await applyStockDelta(productId, after, newColor, newLocationId, session);
    }
    return null;
  }

  const delta = after - before;
  if (delta === 0) return null;
  return applyStockDelta(productId, delta, newColor, newLocationId, session);
}

/**
 * Implements Perpetual Weighted Average Inventory Costing strictly for
 * "Delivered" inventory purchases. Purchases still in "Ordered" or any
 * non-delivered state do not affect product costPrice.
 */
export async function reconcileCostPriceForPurchase({
  productId,
  oldStatus = null,
  oldQuantity = 0,
  oldCost = 0,
  oldHasProduct = false,
  newStatus = null,
  newQuantity = 0,
  newCost = 0,
  newHasProduct = false,
}) {
  const isOldDelivered = oldStatus === "Delivered" && oldHasProduct;
  const isNewDelivered = newStatus === "Delivered" && newHasProduct;

  // Ignore non-delivered purchases (e.g., "Ordered") so undelivered stock
  // never distorts the product's unit cost price.
  if (!isOldDelivered && !isNewDelivered) {
    return null;
  }

  const beforeUnits = isOldDelivered ? Number(oldQuantity) || 0 : 0;
  const afterUnits = isNewDelivered ? Number(newQuantity) || 0 : 0;

  const beforeTotalCost = beforeUnits > 0 ? Number(oldCost) || 0 : 0;
  const afterTotalCost = afterUnits > 0 ? Number(newCost) || 0 : 0;

  const netUnits = afterUnits - beforeUnits;
  const netCostDelta = afterTotalCost - beforeTotalCost;

  if (netUnits === 0 && netCostDelta === 0) return null;

  const product = await Product.findById(productId);
  if (!product) return null;

  const currentStock = Math.max(0, product.currentStock || 0);
  const currentAvgCost = product.costPrice || 0;
  const currentTotalValuation = currentStock * currentAvgCost;

  let newAvgCost = currentAvgCost;
  const newStock = currentStock + netUnits;

  if (newStock <= 0) {
    newAvgCost = 0;
  } else {
    const newTotalValuation = Math.max(0, currentTotalValuation + netCostDelta);
    newAvgCost = newTotalValuation / newStock;
  }

  const roundedAvgCost = Math.round(Math.max(0, newAvgCost) * 100) / 100;

  await Product.findByIdAndUpdate(productId, { costPrice: roundedAvgCost });
  return roundedAvgCost;
}

export function matchOrder(ocrText, pendingSales) {
  const text = (ocrText || "").toLowerCase();
  const matches = (pendingSales || []).map((sale) => {
    let score = 0;
    const matchedOn = [];

    const orderId = (sale.orderId || "").toLowerCase();
    if (orderId && text.includes(orderId)) {
      score += 50;
      matchedOn.push("orderId");
    }

    const phone = (sale.customerPhone || "").toLowerCase();
    if (phone && text.includes(phone)) {
      score += 40;
      matchedOn.push("phone");
    }

    const customer = (sale.pointOfContact || "").toLowerCase();
    if (customer && customer.length > 2 && text.includes(customer)) {
      score += 30;
      matchedOn.push("customer");
    }

    return {
      sale,
      score,
      matchedOn,
    };
  });

  matches.sort((a, b) => b.score - a.score);
  return { matches };
}

export { applyStockDelta };