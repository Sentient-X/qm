import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { sxServer } from "../src/sx-server.ts";

test("SX portal never forwards signed-out calls, cross-site writes, or native QM actions", async (t) => {
  const origin = "https://qm.example.test";
  const app = sxServer(origin, "owner");
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => {
    app.close();
  });
  const addr = app.address();
  assert.ok(addr && typeof addr === "object");
  const url = "http://127.0.0.1:" + addr.port;
  const { request } = await import("node:http");
  const get = (path: string, headers: Record<string, string>, method = "POST") =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        url + path,
        { method, headers: { host: "qm.example.test", "Content-Type": "application/json", origin, ...headers } },
        (r) => {
          r.resume();
          resolve(r.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
  assert.equal(await get("/", {}, "GET"), 200);
  assert.equal(await get("/", { host: "foreign.example.test" }, "GET"), 403);
  assert.equal(await get("/sx/QueueAgentInput", { origin: "https://other.example.test" }), 403);
  assert.equal(await get("/sx/QueueAgentInput", { cookie: "portal_session=other" }), 401);
  assert.equal(await get("/sx/ListAgentSessions", {}), 401);
  assert.equal(await get("/api/sessions", {}, "GET"), 404);
  assert.equal(await get("/assets/../sx-server.ts", {}, "GET"), 404);
});

test("issued device keys are revoked if sign-in cannot finish", async (t) => {
  const origin = "https://qm.example.test";
  const app = sxServer(origin, "owner");
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => {
    app.close();
  });
  const addr = app.address();
  assert.ok(addr && typeof addr === "object");
  const { request } = await import("node:http");
  const post = (path: string, cookie = "") =>
    new Promise<{ status?: number; cookie?: string }>((resolve, reject) => {
      const req = request(
        "http://127.0.0.1:" + addr.port + path,
        {
          method: "POST",
          headers: { host: "qm.example.test", origin, "Content-Type": "application/json", cookie },
        },
        (r) => {
          r.resume();
          r.on("end", () => resolve({ status: r.statusCode, cookie: r.headers["set-cookie"]?.[0]?.split(";")[0] }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let mode = "";
  const revoked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/api/auth/device/authorizations")
      return Response.json({ device_code: "device", user_code: "code", interval: 1, expires_in: 60 });
    if (path === "/api/auth/device/token/expiring")
      return Response.json({
        access_token: mode,
        token_type: mode === "type" ? "unknown" : "Bearer",
        expires_at: new Date(now + 60000).toISOString(),
      });
    if (path === "/api/auth/session") {
      if (mode === "timeout") throw new Error("timeout");
      if (mode === "malformed") return new Response("{");
      return Response.json({ principal: { id: mode, kind: "user", subject: "user" } });
    }
    if (path === "/api/auth/credentials/current" && init.method === "DELETE") {
      revoked.push(new Headers(init.headers).get("authorization") ?? "");
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected operation");
  });
  for (const [scenario, status] of [
    ["timeout", 502],
    ["malformed", 502],
    ["type", 401],
    ["foreign", 403],
    ["owner", 200],
  ] as const) {
    mode = scenario;
    const pending = await post("/login/begin");
    assert.ok(pending.cookie);
    now += 1100;
    const result = await post("/login/check", pending.cookie);
    assert.equal(result.status, status, mode);
    assert.equal((await post("/login/check", pending.cookie)).status, 401);
    if (mode === "owner") {
      assert.ok(result.cookie);
      assert.equal(revoked.length, 4);
      assert.equal((await post("/sx/logout", result.cookie)).status, 200);
      assert.equal((await post("/sx/me", result.cookie)).status, 401);
    } else assert.ok(!result.cookie);
    assert.equal(revoked.at(-1), "Bearer " + mode);
  }
  assert.equal(revoked.length, 5);
});
