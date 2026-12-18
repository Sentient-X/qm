import assert from "node:assert/strict";
import { it } from "node:test";
import { createRavenClient, ravenInbound } from "../src/surfaces/raven/client.ts";
import { provision } from "../src/surfaces/raven/provision.ts";
import {
  signGenericChat,
  signGenericChatRequest,
  parseGenericChatEvent,
} from "../src/surfaces/generic-chat/protocol.ts";
import { createMcpServerStore } from "../src/mcp/mcp-server-store.ts";
import { createMcpToolService } from "../src/mcp/mcp-tool-service.ts";
import { configStoreMaps, createConfigStore } from "../src/resolution/config-store.ts";
import { scopeId } from "../src/types.ts";
import { withTenant, currentTenant } from "../src/tenants/context.ts";
import { onTenantLoad } from "../src/tenants/cache.ts";
import { loadTenantSettings } from "../src/tenants/settings.ts";
import { tenantLookup } from "../src/tenants/lookup.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";

describeTwoTenants("Raven and ERP", (db) => {
  it("binds signed events and replies to one tenant and isolates each person's ERP and Google connections", async (t) => {
    const [a, b] = db.tenants;
    const env = {
      DATABASE_URL: db.appDatabaseUrl,
      QM_OWNER_DATABASE_URL: db.ownerDatabaseUrl,
      ORG_ID: "example",
      QM_TENANT: a,
      CONNECTOR_SECRET_KEY: "a".repeat(40),
      RAVEN_TOKEN: "test:token",
      RAVEN_SIGNING_SECRET: "b".repeat(40),
      ERP_SITE: "https://erp.example.org",
      ERP_OAUTH_CLIENT_ID: "erp-client",
      GOOGLE_WORKSPACE_DOMAIN: "example.org",
      GOOGLE_OAUTH_CLIENT_ID: "google-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "google-secret",
    };
    await provision(env);
    await provision(env);
    await assert.rejects(provision({ ...env, ERP_SITE: "http://erp.example.org" }));
    const off = onTenantLoad(() => loadTenantSettings(db.app));
    t.after(off);
    const user = { id: "a", email: "alice@example.org" };
    const body = JSON.stringify({
      protocol: 2,
      type: "message.created",
      account: a,
      event_id: "event",
      message: { id: "559295297076073643601519", body: "hi", created_at: "2026-12-18T15:00:00Z", user },
      chat: { id: "chat", kind: "dm", members: [user, { id: "qm", bot: true }] },
    });
    const at = String(Math.floor(Date.now() / 1000));
    let received = 0;
    const handle = ravenInbound(tenantLookup(db.app).exists, async (event) => {
      assert.equal(currentTenant(), a);
      assert.equal(parseGenericChatEvent(event).success, true);
      received++;
      return { status: 200, body: { ok: true } };
    });
    const sig = signGenericChat(env.RAVEN_SIGNING_SECRET, at, body);
    assert.equal((await handle(a, at, sig, body)).status, 200);
    assert.equal((await handle(a, at, sig, body + " ")).status, 401);
    assert.equal((await handle(b, at, sig, body)).status, 401);
    const other = body.replace(a, b);
    assert.equal((await handle(a, at, signGenericChat(env.RAVEN_SIGNING_SECRET, at, other), other)).status, 401);
    assert.equal(received, 1);
    const client = createRavenClient(async (url, init) => {
      const headers = new Headers(init?.headers);
      const path = "/api/method/qm_raven.api.dispatch";
      assert.equal(String(url), env.ERP_SITE + path);
      assert.equal(headers.get("authorization"), "token test:token");
      assert.equal(
        headers.get("x-agent-app-signature"),
        signGenericChatRequest(
          env.RAVEN_SIGNING_SECRET,
          headers.get("x-agent-app-request-timestamp")!,
          a,
          path,
          String(init!.body),
        ),
      );
      return Response.json({ message: { message_id: "55" } });
    });
    const servers = createMcpServerStore(db.maps.map("mcp_servers"));
    await withTenant(a, async () => {
      const msg = { chat_id: "chat", body: "hello", client_message_id: "key" };
      assert.deepEqual(await client.post(a, msg), { message_id: "55" });
      await assert.rejects(client.post(b, msg), /not bound/);
      const google = await createConfigStore("example", {
        ...configStoreMaps(db.maps.map),
        connectorSecretKey: env.CONNECTOR_SECRET_KEY,
      }).getConnectorClientSecret(scopeId("org", "example"), "google");
      assert.equal(google?.clientSecret, env.GOOGLE_OAUTH_CLIENT_SECRET);
      assert.deepEqual(google?.scopes, ["openid", "email", "https://www.googleapis.com/auth/drive.readonly"]);
      const service = createMcpToolService({ servers });
      t.after(() => service.close());
      const id = user.email;
      const personal = scopeId("personal", id);
      const group = scopeId("channel", "chat");
      assert.deepEqual(
        (await service.toolDefsFor(id, personal)).map((x) => x.name),
        ["erp_sign_in"],
      );
      assert.deepEqual(await service.toolDefsFor(id, group), []);
      assert.deepEqual(await service.toolDefsFor("bob@example.org", personal), []);
      await assert.rejects(service.call("erp_sign_in", {}, id, undefined, group), /private conversation/);
    });
    await withTenant(b, async () => assert.deepEqual(await servers.list(), []));
  });
});
