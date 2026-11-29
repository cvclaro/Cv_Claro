import express from "express";
import crypto from "node:crypto";

const app = express();
app.use(express.json({ limit: "32kb" }));

const PORT = process.env.PORT || 10000;
const FRONTEND_URL = (process.env.FRONTEND_URL || "https://cv-claro.onrender.com").replace(/\/$/, "");
const MP_API = "https://api.mercadopago.com";
const PRICE = 6000;
const CURRENCY = "ARS";

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === FRONTEND_URL) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function requireConfig(res) {
  if (!process.env.MP_ACCESS_TOKEN || !process.env.SESSION_SECRET) {
    res.status(503).json({ error: "El servidor de pagos todavía no está configurado." });
    return false;
  }
  return true;
}

function signOrder(id) {
  return crypto.createHmac("sha256", process.env.SESSION_SECRET).update(id).digest("hex");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "cv-claro-payments" }));

app.post("/api/create-order", async (_req, res) => {
  if (!requireConfig(res)) return;
  try {
    const externalReference = "CVCLARO-" + crypto.randomUUID();
    const response = await fetch(MP_API + "/v1/orders", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + process.env.MP_ACCESS_TOKEN,
        "Content-Type": "application/json",
        "X-Idempotency-Key": crypto.randomUUID()
      },
      body: JSON.stringify({
        type: "online",
        processing_mode: "manual",
        capture_mode: "automatic",
        total_amount: PRICE.toFixed(2),
        external_reference: externalReference,
        description: "Descarga de currículum en PDF - CV Claro",
        items: [{
          title: "Descarga de currículum en PDF - CV Claro",
          quantity: 1,
          unit_price: PRICE.toFixed(2)
        }],
        config: {
          online: {
            success_url: FRONTEND_URL + "/?payment=success",
            failure_url: FRONTEND_URL + "/?payment=failure",
            pending_url: FRONTEND_URL + "/?payment=pending",
            auto_return: "approved"
          }
        }
      })
    });

    const data = await response.json();
    if (!response.ok || !data.checkout_url || !data.id) {
      console.error("Mercado Pago create order error:", response.status, data);
      return res.status(502).json({ error: "Mercado Pago no pudo crear el pago. Revisá las credenciales y la configuración de la aplicación." });
    }

    res.json({ orderId: data.id, checkoutUrl: data.checkout_url, proof: signOrder(data.id) });
  } catch (error) {
    console.error("Create order failed:", error.message);
    res.status(500).json({ error: "No se pudo iniciar el pago. Intentá nuevamente." });
  }
});

app.get("/api/verify-order/:id", async (req, res) => {
  if (!requireConfig(res)) return;
  const orderId = String(req.params.id || "");
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(orderId)) return res.status(400).json({ error: "Identificador de pago inválido." });
  if (!safeEqual(signOrder(orderId), req.query.proof)) return res.status(403).json({ error: "No se pudo validar esta compra." });

  try {
    const response = await fetch(MP_API + "/v1/orders/" + encodeURIComponent(orderId), {
      headers: { "Authorization": "Bearer " + process.env.MP_ACCESS_TOKEN }
    });
    const order = await response.json();
    if (!response.ok) {
      console.error("Mercado Pago verify order error:", response.status, order);
      return res.status(502).json({ error: "No se pudo consultar el estado del pago." });
    }

    const approved =
      order.status === "processed" &&
      order.status_detail === "accredited" &&
      order.external_reference?.startsWith("CVCLARO-") &&
      Number(order.total_paid_amount) >= PRICE &&
      order.currency === CURRENCY;

    res.json({ approved, status: order.status, statusDetail: order.status_detail });
  } catch (error) {
    console.error("Verify order failed:", error.message);
    res.status(500).json({ error: "No se pudo verificar el pago." });
  }
});

app.listen(PORT, "0.0.0.0", () => console.log("CV Claro payments API listening on", PORT));
