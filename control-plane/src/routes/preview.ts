import { Hono } from "hono";
import type { PreviewController } from "../controllers/preview.controller";

export function createPreviewRoutes(controller: PreviewController): Hono {
  const app = new Hono();
  // No preview answer may be cached. A cached redirect would keep pointing at
  // a sandbox that is gone once the task has a new one, and a cached page
  // would show a state that has passed.
  app.use("/preview/*", async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "no-store");
  });
  app.get("/preview/:taskId", (c) => controller.index(c));
  app.get("/preview/:taskId/status", (c) => controller.status(c));
  app.post("/preview/:taskId/wake", (c) => controller.wake(c));
  app.get("/preview/:taskId/svc/:name/*", (c) => controller.service(c));
  app.get("/preview/:taskId/svc/:name", (c) => controller.service(c));
  return app;
}
