import Product from "../models/Product.js";
import Sale from "../models/Sale.js";
import Purchase from "../models/Purchase.js";
import Contact from "../models/Contact.js";

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildFlexiblePattern = (raw) => {
  const alnumChars = String(raw).replace(/[^a-zA-Z0-9]/g, "");
  if (!alnumChars) return escapeRegex(raw);
  return alnumChars
    .split("")
    .map((ch) => escapeRegex(ch))
    .join("[\\s\\-_]*");
};

const buildTokenAndPhraseRegex = (raw) => {
  const tokens = String(raw)
    .trim()
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  const parts = [buildFlexiblePattern(raw)];
  if (tokens.length > 1) {
    parts.push(...tokens.map((t) => buildFlexiblePattern(t)));
  }
  return new RegExp(Array.from(new Set(parts)).join("|"), "i");
};

// GET /api/search?q=
// Fans one query out across all three collections in parallel and returns
// a small, ranked set from each so the search modal can render instantly.
export const search = async (req, res) => {
  try {
    const q = (req.query.q || "").trim();
    if (!q) return res.json({ products: [], sales: [], purchases: [] });

    const rx = buildTokenAndPhraseRegex(q);
    const codeRx = new RegExp(buildFlexiblePattern(q), "i");

    const matchingSales = await Sale.find({
      $or: [
        { orderId: codeRx },
        { orderId: rx },
        { pointOfContact: rx },
        { deliveryPartner: rx },
        { billNo: codeRx },
        { billNo: rx },
        { customerPhone: codeRx },
      ],
    })
      .select("orderId")
      .limit(20);

    const baseOrderIds = Array.from(
      new Set(
        matchingSales.map((s) => {
          if (!s.orderId) return s._id.toString();
          return s.orderId.split("-line-")[0];
        })
      )
    );

    const saleGroupPromises = baseOrderIds.map((baseId) => {
      const escapedBase = escapeRegex(baseId);
      return Sale.find({
        $or: [
          { orderId: baseId },
          { orderId: { $regex: `^${escapedBase}-line-` } },
        ],
      })
        .populate("product", "name")
        .sort({ orderDate: -1 });
    });

    const [products, saleGroups, purchases, contacts] = await Promise.all([
      Product.find({ $or: [{ name: rx }, { sku: codeRx }, { sku: rx }] })
        .limit(6)
        .select("name sku type retailPrice currentStock"),

      Promise.all(saleGroupPromises),

      Purchase.find({
        $or: [{ productName: rx }, { supplier: rx }, { notes: rx }, { tags: rx }],
      })
        .limit(6)
        .sort({ orderDate: -1 }),

      Contact.find({ $or: [{ name: rx }, { email: rx }, { phone: codeRx }, { phone: rx }] })
        .limit(6)
        .sort({ name: 1 })
        .select("name email phone"),
    ]);

    const sales = saleGroups
      .map((groupLines) => {
        if (!groupLines || !groupLines.length) return null;

        const primary =
          groupLines.find((l) => l.billNo) ||
          groupLines.find((l) => l.pointOfContact) ||
          groupLines[0];

        const deliveryLine =
          groupLines.find(
            (l) =>
              l.deliveryFeeCharged !== null &&
              l.deliveryFeeCharged !== undefined
          ) || groupLines[0];

        const lineTotalSum = groupLines.reduce(
          (sum, l) => sum + (Number(l.lineTotal) || 0),
          0
        );
        const deliveryFee = Number(deliveryLine?.deliveryFeeCharged) || 0;
        const grandTotal = Math.round((lineTotalSum + deliveryFee) * 100) / 100;

        const productNames = groupLines
          .map((l) =>
            l.product?.name
              ? `${l.product.name}${l.color ? ` (${l.color})` : ""}`
              : null
          )
          .filter(Boolean);

        const notes = groupLines.map((l) => l.notes).filter(Boolean).join(" ");
        const invoiceRemarks = groupLines
          .map((l) => l.invoiceRemarks)
          .filter(Boolean)
          .join(" ");

        return {
          _id: primary._id,
          orderId: primary.orderId ? primary.orderId.split("-line-")[0] : "",
          pointOfContact: primary.pointOfContact,
          billNo: primary.billNo,
          status: primary.status,
          color: primary.color,
          notes,
          invoiceRemarks,
          product: {
            name:
              productNames.length > 1
                ? `${productNames[0]} (+${productNames.length - 1} more)`
                : productNames[0] || "—",
          },
          grandTotal,
        };
      })
      .filter(Boolean)
      .slice(0, 6);

    res.json({ products, sales, purchases, contacts });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};