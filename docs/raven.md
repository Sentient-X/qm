# Raven and ERP for a self-hosted QM workspace

Raven is an optional QM chat surface. It uses the shared chat runtime for turns, participant checks, history, approvals and queued replies. It runs without Slack. The Python package in `plugins/qm_raven` installs on the Frappe site where Raven runs. It uses a dedicated ordinary Raven user, with no ERP business roles, so Raven can enforce the same membership and message ownership rules as its own clients.

## Install one workspace

Use one Frappe site per QM tenant. This adapter binds one chat identity and one tenant per site. Do not install multiple companies into the same binding. Choose a dedicated service user with the Raven User role, generate an API key for it and add it to the channels it should hear. Reserve this account solely for the adapter. Once enabled, its requests to other Frappe paths are refused. A group DM is never interpreted as someone's private workspace.

1. Build this checkout using the [source instructions](source-forks.md). Use a separate QM database and application role with row-level security. Migrate as the owner, then run `node scripts/db.ts grant <application_role>` with the owner URL in `DATABASE_URL`. Use `node scripts/tenant.ts list` as the owner to select the intended tenant. Match the org ID, sign-in email domain and persistent connector key to the running QM configuration. Keep the owner URL out of core and sandbox environments.
2. On a test bench with Frappe 16 and Raven 2.8.5, copy the entire `plugins/qm_raven` directory to `apps/qm_raven`. From the bench root, install it using `./env/bin/pip install -e apps/qm_raven` or the bench's uv equivalent. Include `qm_raven` once in `sites/apps.txt`. Install with `bench --site <site> install-app qm_raven` and reload just that bench's web and worker processes. Check the dependency lock against any existing frappe-mcp install. Raven message handlers save an encrypted pending event in a Frappe Integration Request in the original transaction. The default queue sends it after commit. Enable the site's scheduler and run `bench --site <site> migrate` when updating the app to register the retry hook. The scheduler retries outstanding rows by stable event ID, oldest attempt first, subject to available default queue capacity. The HTTP timeout uses half the configured job budget to leave time for connection, response and acknowledgment. Acknowledged and no-longer-authorized events are removed. Monitor queued rows with service `QM Raven` and failed jobs before site log retention expires. Drain the queue before rotating keys or disabling the app.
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

6. From the source root, run `node --env-file=/secure/provision.env scripts/setup-raven.ts` with a private operator file containing the keys below. The script uses the application login for connector records and a separate owner login for tenant settings. Its writes are sequential. Resolve any error and rerun with the same bindings. Configure tenant sign-in and email admission separately. This script leaves access policy unchanged. It replaces the scopes on a matching Google registration and re-enables matching connectors. Back up prior configuration first.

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

## Native approval buttons

Build the Raven web and mobile clients with the included renderers to put the approval controls in the message. The patch targets Raven 2.8.5 at `d8bf81d62257cf7998bee20c4af48b1e5b2e1971`. Use the complete Raven source tree including its mobile project. From the bench root apply the patch before your normal Raven build.

```sh
git -C apps/raven apply --check ../qm_raven/client/raven-2.8.5.patch
git -C apps/raven apply ../qm_raven/client/raven-2.8.5.patch
(cd apps/raven/frontend && npm run build)
```

Install the Raven frontend dependencies before the build. Publish the resulting assets using the bench's usual deployment process. Rebuild and distribute the mobile application from the same patched source. Installing the Python app alone leaves the stock clients unchanged. Those clients have a **Review request** link to the same buttons on a signed-in Frappe page. Set the site's `host_name` to its externally accessible HTTPS origin. A GET, link preview, emoji or text reply cannot approve a request.

The patch adds a review marker to Raven's timeline and realtime payloads and shares the approval and activity hooks across clients. Restart Raven web and worker processes after applying the patch. Apply once to the pinned revision. Before upgrading, reverse the original patch and rebuild.

```sh
git -C apps/raven apply -R ../qm_raven/client/raven-2.8.5.patch
```

- The requester sees the operation, details and available decisions. One-time and standing credential grants have distinct labels. For tool calls, session grants need explicit support and standing grants need a known scope. A batch gets one review covering the displayed calls. Inconsistent coverage or cautions suppress the standing grant. Stale choices refresh the card.
- The message stores the private review encrypted with Frappe's site key. Back up that key securely. The service account, tenant, channel, message, active requester and expiry are checked before delivery. QM checks the requester, conversation and current approval again. Decisions use Frappe's POST API and default queue. A receipt replaces the original controls. Check failed jobs if a decision stays pending.
- Treat the app as trusted site code. Site administrators with access to the encryption key or the server can read sealed reviews. Keep approval API responses and the review page out of reverse proxy caches.

## Differences from Slack

| QM operation                         | Raven behavior                                                                                                                                                                                                                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DMs, channel mentions and follow-ups | Native Raven DMs, channel membership, mention spans and message threads. Use the mention picker when addressing QM. Ambiguous outbound names remain plain text.                                                                                                                                    |
| Reach a teammate or channel          | Exact email or unique full name, or an unambiguous channel name. New DMs need a shared workspace with the service account unless the recipient is already in the conversation. QM checks internal membership before opening a DM.                                                                  |
| Reach a group                        | A private Raven channel with the requested roster, requester and service account. The adapter reuses the exact group. Creation requires a clear shared workspace allowing channel creation. Admin-only workspaces should use a named channel.                                                      |
| Read older messages                  | Native history includes messages from before installation, pagination, thread roots, reactions and attached file names. Named-channel reads require access for the current audience. The file endpoint checks the message and attachment against the requested room.                               |
| Search                               | The Raven tool searches this conversation by default. Use source `mirror` for cached events or `raven` for the current chat and shared, joined channel timelines. This does not search employees' other private conversations or every thread in the workspace. Open a thread to read its replies. |
| Reactions and updates                | QM can react to the trigger or recent messages, edit and delete its own messages, attach local files and pin messages. Emoji reactions use Unicode. Remote files and Slack custom emoji are outside this adapter.                                                                                  |
| Working state                        | Rebuilt clients show active QM work alongside human typing. Updates expire after 12 seconds without a heartbeat. This is transient. It does not maintain Slack's persistent task panel across a restart.                                                                                           |
| Other products                       | The chat adapter covers QM's conversational tools. Slack OAuth, independent Slack inbox and loop ingestion, Slack links and Slack-specific APIs remain separate.                                                                                                                                   |

## Behavior and verification

- Use an isolated bench before production. Exercise a DM, a channel mention and a follow-up in a thread. Confirm a second user cannot see review details or decide someone else's request. Try a stale card, a one-time approval, a denial and a duplicate delivery. Confirm the requester sees one receipt on the original message.
- Check a private group with a changed roster and a channel invisible to one participant. Confirm a history search cannot cross that boundary. Verify working status alongside another person's typing and after a lost socket.
- In a personal conversation ask to connect ERP, then list permitted types and read a known record. The endpoint exposes only search_doctypes, describe_doctype, list_documents and get_document. An empty site list exposes no types. Listing uses exact fields and filters. Each request reads one page, with 20 records by default. Advance `start` by the rows received. A result over the 99,000-character tool text budget in `src/agent/agent-tools/record.ts` returns a request for a smaller selection. Child tables, password fields and hidden fields are omitted. Repeat with a second user lacking access and confirm both list and direct lookup are denied. Verify the ERP tools disappear in a shared channel. Use a private Drive file for the equivalent Google check.
- Confirm redelivery creates one reply. Verify edits, deletion, pinning, reactions, a private file and a thread follow-up. Check Frappe failed jobs and QM delivery errors. For conversation context the adapter shares the Slack recent-message count and per-message history preview budget. Use explicit reads for longer text. Test through the real reverse proxy with its body limits. Large base64 attachments can exceed request limits. The optional MCP streaming GET returns 405 on this POST-based adapter.
- Roll back by first revoking this client's user grants and the Raven API key. Disable the ERP and Google registrations, remove the tenant's raven setting with `node scripts/tenant.ts settings set <tenant> raven null`, then remove the private site settings and reload the affected workers. Keep the restriction hook active until tokens are revoked. Restore prior Google settings if applicable. No new database tables, columns or indexes are required.
