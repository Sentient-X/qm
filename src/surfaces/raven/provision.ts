import { z } from "zod";
import { createPgPool } from "../../persistence/pg-pool.ts";
import { createPostgresMapFactory } from "../../persistence/durable-map.ts";
import type { McpServer } from "../../mcp/mcp-server-store.ts";
import { createConfigStore, configStoreMaps } from "../../resolution/config-store.ts";
import { inTenant } from "../../tenants/claim.ts";
import { runTenantCommand } from "../../tenants/operator.ts";
import { tenantSettingsSchema } from "../../tenants/settings.ts";
import { scopeId } from "../../types.ts";

const text = z.string().trim().min(1);
const settings = z.object({
  DATABASE_URL: text,
  QM_OWNER_DATABASE_URL: text,
  CONNECTOR_SECRET_KEY: z.string().min(32),
  ORG_ID: text,
  QM_TENANT: z.uuid(),
  RAVEN_TOKEN: text,
  RAVEN_SIGNING_SECRET: text,
  ERP_SITE: text,
  ERP_OAUTH_CLIENT_ID: text,
  GOOGLE_OAUTH_CLIENT_ID: text,
  GOOGLE_OAUTH_CLIENT_SECRET: text,
  GOOGLE_WORKSPACE_DOMAIN: text.toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]+$/),
});

export async function provision(env: NodeJS.ProcessEnv) {
  const parsed = settings.safeParse(env);
  if (!parsed.success)
    throw new Error("Missing or invalid configuration: " + parsed.error.issues.map((i) => i.path.join(".")).join(", "));
  const config = parsed.data;
  const raven = tenantSettingsSchema.shape.raven.safeParse({
    site: config.ERP_SITE,
    token: config.RAVEN_TOKEN,
    signingSecret: config.RAVEN_SIGNING_SECRET,
  });
  if (!raven.success || !raven.data) throw new Error("Check HTTPS site origin, API token and Raven signing secret");
  const { site } = raven.data;
  const db = createPostgresMapFactory(config.DATABASE_URL);
  const operator = createPgPool(config.QM_OWNER_DATABASE_URL);
  try {
    await inTenant(config.QM_TENANT, async (tenant) => {
      const [access] = await db.pool
        .forTenant(tenant)
        .q("SELECT row_security_active('mcp_servers') AND row_security_active('connector_clients') AS isolated");
      if (!access?.isolated) throw new Error("DATABASE_URL must be the QM application role with row security");
      const [owner] = await operator
        .forTenant(tenant)
        .q("SELECT id FROM tenants WHERE id=$1 AND has_table_privilege('tenants','UPDATE')", [tenant.id]);
      if (!owner) throw new Error("Verify the tenant and QM_OWNER_DATABASE_URL");
      const org = scopeId("org", config.ORG_ID);
      const clients = createConfigStore(config.ORG_ID, {
        ...configStoreMaps(db.map),
        connectorSecretKey: config.CONNECTOR_SECRET_KEY,
      });
      const servers = db.map<McpServer>("mcp_servers");
      const current = await servers.get("erp");
      const previous = await clients.getConnectorClientSecret(org, "google");
      const url = site + "/api/method/qm_raven.erp.handle_mcp";
      if (
        current &&
        (current.url !== url || current.auth !== "oauth-user" || current.clientId !== config.ERP_OAUTH_CLIENT_ID)
      )
        throw new Error("A different ERP connection exists");
      if (
        previous &&
        (previous.clientId !== config.GOOGLE_OAUTH_CLIENT_ID ||
          previous.hostedDomain !== config.GOOGLE_WORKSPACE_DOMAIN)
      )
        throw new Error("A different Google client exists");
      const [row] = await db.pool.forTenant(tenant).q("SELECT settings FROM tenants WHERE id = $1", [tenant.id]);
      if (!row) throw new Error("Unknown tenant");
      const existing = tenantSettingsSchema.parse(row.settings);
      if (existing.raven && existing.raven.site !== site) throw new Error("A different Raven site is already bound");
      await clients.setConnectorClient(org, "google", {
        clientId: config.GOOGLE_OAUTH_CLIENT_ID,
        clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
        hostedDomain: config.GOOGLE_WORKSPACE_DOMAIN,
        enabled: true,
        scopes: ["openid", "email", "https://www.googleapis.com/auth/drive.readonly"],
        updatedBy: "raven-setup",
      });
      await servers.put("erp", {
        id: "erp",
        name: "ERP",
        url,
        auth: "oauth-user",
        credentialScope: "per-user",
        credentialHost: new URL(site).hostname,
        oauthAuthorizeUrl: site + "/api/method/frappe.integrations.oauth2.authorize",
        oauthTokenUrl: site + "/api/method/frappe.integrations.oauth2.get_token",
        oauthScopes: ["all"],
        clientId: config.ERP_OAUTH_CLIENT_ID,
        personalOnly: true,
        readOnly: true,
        enabled: true,
        updatedAt: Date.now(),
        updatedBy: "raven-setup",
        ...(current?.tools ? { tools: current.tools } : {}),
      });
      if (!existing.allowedEmails)
        await runTenantCommand(
          operator,
          [
            "settings",
            "set",
            config.QM_TENANT,
            "allowedEmails",
            JSON.stringify(["@" + config.GOOGLE_WORKSPACE_DOMAIN]),
          ],
          () => {},
        );
      await runTenantCommand(
        operator,
        ["settings", "set", config.QM_TENANT, "raven", JSON.stringify(raven.data)],
        () => {},
      );
    });
  } finally {
    await Promise.all([db.pool.close(), operator.close()]);
  }
}
