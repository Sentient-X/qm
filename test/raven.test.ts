import assert from "node:assert/strict";
import { it } from "node:test";
import { createRavenClient, ravenInbound } from "../src/surfaces/raven/client.ts";
import { createGenericChatTransport } from "../src/surfaces/generic-chat/transport.ts";
import { createGenericChatApprovals, genericChatCard } from "../src/surfaces/generic-chat/approvals.ts";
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
    await assert.rejects(provision({ ...env, GOOGLE_WORKSPACE_DOMAIN: "example..org" }));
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
    const sent: { operation: string; data: Record<string, unknown> }[] = [];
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
      const command = JSON.parse(String(init!.body));
      sent.push(command);
      if (command.operation === "history")
        return Response.json({
          message: {
            messages: [
              {
                id: "145",
                created_at: "2026-12-18T15:00:00.123456+00:00",
                name: "Alice",
                text: "original",
                files: [],
                reactions: [],
                isSelf: false,
              },
            ],
            hasMore: true,
          },
        });
      return Response.json({ message: { message_id: "55" } });
    });
    const servers = createMcpServerStore(db.maps.map("mcp_servers"));
    await withTenant(a, async () => {
      const msg = { chat_id: "chat", body: "hello", client_message_id: "key" };
      assert.deepEqual(await client.post(a, msg), { message_id: "55" });
      await assert.rejects(client.post(b, msg), /not bound/);
      const where = { surface: "raven", account: a, kind: "dm" as const, chat: "chat" };
      const history = await client.history!(where, { viewer: user.email, count: 3, before: "1800000000.0000000176" });
      assert.equal(history.hasMore, true);
      assert.equal(sent.at(-1)?.data.before_id, "176");
      const transport = createGenericChatTransport(
        { client, app: {} as never, blobs: {} as never },
        { where, authorId: "a", trigger: "177" },
        new Set([history.messages[0]!.ts]),
      );
      const start = sent.length;
      await transport.applyReactions([
        { names: ["eyes"], target: history.messages[0]!.ts },
        { names: ["eyes"], targetId: "~unknown" },
      ]);
      assert.deepEqual(
        sent.slice(start).map((command) => command.data.message_id),
        ["145"],
      );
      await transport.typing(true);
      await transport.typing(false);
      assert.ok(sent.at(-1)?.data.activity);
      assert.equal(sent.at(-1)?.data.activity, sent.at(-2)?.data.activity);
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

it("Raven binds decisions to the owner, thread and exact batch on the card", async () => {
  const actor = { externalId: "alice@example.org" };
  const account = "7001";
  const target = "raven:7001:group:room:111";
  const first = { requestId: "first", command: "one", reason: "sensitive", grantCovers: "one" };
  const last = { requestId: "last", command: "two", reason: "sensitive", grantCovers: "two" };
  const batch = [first, last];
  const record = {
    ...last,
    batch,
    createdAt: 100,
    sessionId: "session",
    request: {
      actor,
      deliveryTarget: target,
      surface: "raven",
      surfaceOrigin: { author: { surface: "raven", id: "alice", account } },
    },
  };
  const decisions: unknown[] = [];
  const edits: { body: string; actions: unknown[] }[] = [];
  const client = {
    surface: "raven",
    update: async (_: string, edit: (typeof edits)[number]) => edits.push(edit),
    post: async () => ({}),
  };
  const app = {
    getApproval: async () => record,
    turn: async (body: { approval: unknown }) => {
      decisions.push(body.approval);
      return { status: "queued" };
    },
    readSurfaceMessages: async () => [],
  };
  const card = await genericChatCard(
    "raven",
    { app: app as never },
    { destination: { target, type: "raven", commandApprovalId: "last" }, idempotencyKey: "command-approval:last:100" },
  );
  assert.ok(card);
  assert.deepEqual(
    card.actions.map((a) => a.label),
    ["Allow once", "Deny"],
  );
  assert.deepEqual(card.actions[0]?.userIds, ["alice"]);
  assert.doesNotMatch(card.body, /sensitive/);
  assert.doesNotMatch(card.review!.details, /Allow session|Allow always/);
  assert.match(card.review!.details, /one[\s\S]*two/);
  const { invoke } = createGenericChatApprovals({ app: app as never, client: client as never });
  const click = {
    account,
    kind: "group" as const,
    chat: "room",
    thread: "111",
    messageId: "222",
    actionId: card.actions[0]!.id,
    userId: "alice",
    actor,
    eventId: "event",
  };
  await invoke({ ...click, actor: { externalId: "other@example.org" } });
  await invoke({ ...click, thread: "444" });
  assert.equal(edits.length, 0);
  batch.shift();
  await invoke(click);
  assert.match(edits[0]!.body, /changed/);
  assert.deepEqual(decisions, []);
  batch.unshift(first);
  await invoke(click);
  assert.deepEqual(decisions, [{ requestId: "first", also: ["last"], approved: true, scope: "once" }]);
  assert.deepEqual(edits.at(-1)?.actions, []);
});
