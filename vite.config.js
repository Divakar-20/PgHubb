import { defineConfig } from "vite";
import { handler as createOrderHandler } from "./netlify/functions/create-order.js";
import { handler as verifyPaymentHandler } from "./netlify/functions/verify-payment.js";
import { handler as adminVerifyHandler } from "./netlify/functions/admin-verify.js";
import { handler as dbSyncHandler } from "./netlify/functions/db-sync.js";

function razorpayDevMiddleware() {
  return {
    name: "razorpay-dev-middleware",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const parsedUrl = new URL(req.url || "/", "http://localhost");
        const url = parsedUrl.pathname;
        const staticPageMap = {
          "/privacy": "/privacy.html",
          "/privacy-policy": "/privacy.html",
          "/terms": "/terms.html",
          "/terms-of-service": "/terms.html",
          "/demo-pdf": "/sample_invoice_preview.html",
          "/demo-receipt": "/sample_invoice_preview.html",
          "/pg-near-me": "/pg-near-me.html",
          "/pg-in-chennai": "/pg-in-chennai.html",
          "/pg-in-coimbatore": "/pg-in-coimbatore.html",
          "/pg-in-madurai": "/pg-in-madurai.html",
          "/pg-in-trichy": "/pg-in-trichy.html",
        };
        if (req.method === "GET" && staticPageMap[url]) {
          req.url = staticPageMap[url];
          return next();
        }
        const isDbSyncGet = req.method === "GET" && url === "/api/db-sync";
        const isApiPost = req.method === "POST" && (
          url === "/api/create-order" ||
          url === "/api/verify-payment" ||
          url === "/api/admin-verify" ||
          url === "/api/db-sync"
        );
        if (isDbSyncGet || isApiPost) {
          let rawBody = "";
          if (req.method === "POST") {
            const buffers = [];
            for await (const chunk of req) buffers.push(chunk);
            rawBody = Buffer.concat(buffers).toString("utf-8");
          }
          const event = {
            httpMethod: req.method,
            body: rawBody,
            queryStringParameters: Object.fromEntries(parsedUrl.searchParams.entries()),
            headers: req.headers
          };

          try {
            const handler = url === "/api/create-order"
              ? createOrderHandler
              : url === "/api/verify-payment"
                ? verifyPaymentHandler
                : url === "/api/db-sync"
                  ? dbSyncHandler
                  : adminVerifyHandler;
            const result = await handler(event);
            let parsedAction = url === "/api/db-sync" ? (parsedUrl.searchParams.get("action") || "GET") : url;
            try {
              if (rawBody) parsedAction = JSON.parse(rawBody).action || parsedAction;
            } catch (_) {}
            const logPreview = (result.statusCode || 200) >= 400 ? ` -> ${String(result.body || "").slice(0, 220)}` : "";
            console.log(`[vite-api] ${req.method} ${url} (${parsedAction}) => ${result.statusCode || 200}${logPreview}`);
            res.statusCode = result.statusCode || 200;
            res.setHeader("Content-Type", "application/json");
            res.end(result.body);
            return;
          } catch (err) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
        }
        next();
      });
    }
  };
}

export default defineConfig({
  plugins: [razorpayDevMiddleware()],
  server: { host: "0.0.0.0" },
});
