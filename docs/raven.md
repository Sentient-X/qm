# Raven and ERP for a self-hosted QM workspace

Raven is an optional QM chat surface. It uses the shared chat runtime for turns, participant checks, history, approvals and queued replies. It runs without Slack. The Python package in `plugins/qm_raven` installs on the Frappe site where Raven runs. It uses a dedicated ordinary Raven user, with no ERP business roles, so Raven can enforce the same membership and message ownership rules as its own clients.

## Install one workspace

Use one Frappe site per QM tenant. This adapter binds one chat identity and one tenant per site. Do not install multiple companies into the same binding. Choose a dedicated service user with the Raven User role, generate an API key for it and add it to the channels it should hear. Reserve this account solely for the adapter. Once enabled, its requests to other Frappe paths are refused. A group DM is never interpreted as someone's private workspace.

1. Build this checkout using the [source instructions](source-forks.md). Use a separate QM database and application role with row-level security. Migrate as the owner, then run `node scripts/db.ts grant <application_role>` with the owner URL in `DATABASE_URL`. Use `node scripts/tenant.ts list` as the owner to select the intended tenant. Match the org ID, sign-in email domain and persistent connector key to the running QM configuration. Keep the owner URL out of core and sandbox environments.
2. On a test bench with Frappe 16 and Raven 2.8.5, copy the entire `plugins/qm_raven` directory to `apps/qm_raven`. From the bench root, install it using `./env/bin/pip install -e apps/qm_raven` or the bench's uv equivalent. Include `qm_raven` once in `sites/apps.txt`. Install with `bench --site <site> install-app qm_raven` and reload just that bench's web and worker processes. Check the dependency lock against any existing frappe-mcp install. Raven message handlers enqueue work after commit on Frappe's default queue.
3. Register a dedicated public Frappe OAuth client using Authorization Code, response Code, token endpoint authentication None, PKCE S256 and scope `all`. Use the exact callback `https://<qm-host>/v1/connectors/oauth/erp/callback`. Keep consent enabled. Frappe's general scope is further restricted by the app's authentication hook to the read-only ERP MCP endpoint. Use the client ID in both site settings and QM setup. Never reuse a Frappe client from another application.
4. Register a Google web OAuth client with callback `https://<qm-host>/v1/connectors/oauth/google/callback`. Enable Drive, Docs, Sheets and Slides APIs. The preset requests openid, email and drive.readonly. It configures the company domain for the company account slot. It grants no implicit access to employee accounts. Each member connects their own account.
5. Merge the following example keys into that site's private site_config.json, preserving unrelated settings. Use an independent, randomly generated signing secret of at least 32 characters. Use HTTPS origins without trailing slashes. Choose the ordinary business record types that exist on that site.

```json
{
  "qm_raven": {
    "tenant": "<qm-tenant-uuid>",
    "url": "https://qm.example.org",
    "user": "qm@example.org",
    "secret": "<signing-secret>"
  },
  "qm_erp_client": "<dedicated-public-client-id>",
  "qm_erp_doctypes": ["Customer", "Item", "Project", "Task", "Sales Order"]
}
```

6. From the source root, run `node --env-file=/secure/provision.env scripts/setup-raven.ts` with a private operator file containing the keys below. The script uses the application login for connector records and a separate owner login for tenant settings. Its writes are sequential. Resolve any error and rerun with the same bindings. The script preserves an existing tenant email allowlist. On fresh installs it initializes that list to the supplied Workspace domain. It replaces the scopes on a matching Google registration and re-enables matching connectors. Back up prior configuration first.

```dotenv
ORG_ID=example
QM_TENANT=
DATABASE_URL=
QM_OWNER_DATABASE_URL=
CONNECTOR_SECRET_KEY=
ERP_SITE=https://erp.example.org
ERP_OAUTH_CLIENT_ID=
RAVEN_TOKEN=
RAVEN_SIGNING_SECRET=
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
GOOGLE_WORKSPACE_DOMAIN=example.org
```

The token format is `api_key:api_secret`. Never commit this file. The Google client secret uses QM's encrypted connector store. The Raven token and signing secret are sensitive tenant settings in Postgres. Protect database access, replicas and backups accordingly. Use a different token, signing secret and connector key per deployment. Refresh the core and worker processes after provisioning. Do not pass the setup file to the sandbox.

## Behavior and verification

- DM the service user. In a channel, use Raven's actual mention picker. A channel reply opens or follows the root's Raven thread. Group traffic outside mentions follows QM's usual ambient behavior. Channel membership determines visibility. Open and public channels include the workspace roster. Nonmembers and unverifiable users are handled conservatively. History starts with observed events.
- To answer a card, use Raven's Reply on the original card and type the exact numbered command, for example `qm 1`. QM validates the acting person and pending request. Test rejection from a second account. Raven has no Slack Block Kit or task-card renderer. Typing is a realtime update and can temporarily replace the displayed typing list. Outbound text uses Markdown converted to HTML. Remote attachments and Slack-specific UI interactions are outside this adapter.
- In a personal conversation ask to connect ERP, then list permitted types and read a known record. The endpoint exposes only search_doctypes, describe_doctype, list_documents and get_document. An empty site list exposes no types. Listing uses exact fields and filters. Child tables, password fields and hidden fields are omitted. Repeat with a second user lacking access and confirm both list and direct lookup are denied. Verify the ERP tools disappear in a shared channel. Use a private Drive file for the equivalent Google check.
- Confirm redelivery creates one reply. Verify edits, deletion, pinning, reactions, a private file and a thread follow-up. Check Frappe failed jobs and QM delivery errors. Test through the real reverse proxy with its body limits. Large base64 attachments can exceed request limits. The optional MCP streaming GET returns 405 on this POST-based adapter.
- Roll back by first revoking this client's user grants and the Raven API key. Disable the ERP and Google registrations, remove the tenant's raven setting with `node scripts/tenant.ts settings set <tenant> raven null`, then remove the private site settings and reload the affected workers. Keep the restriction hook active until tokens are revoked. Restore prior allowlists and Google settings if applicable. No new database tables, columns or indexes are required.
