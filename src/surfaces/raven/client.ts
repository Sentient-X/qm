import { z } from "zod";
import { inTenant } from "../../tenants/claim.ts";
import { isTenantId } from "../../tenants/context.ts";
import { tenantSettings } from "../../tenants/settings.ts";
import { publicFetch, type AddressFetch } from "../../util/network.ts";
import { GenericChatHttpError, type GenericChatClient, GENERIC_CHAT_CLAIM_MS } from "../generic-chat/client.ts";
import { signedGenericChatHandler } from "../generic-chat/inbound.ts";
import {
  ACCOUNT_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  signGenericChatRequest,
} from "../generic-chat/protocol.ts";

export const RAVEN_HOST = { surface: "raven", label: "Raven", nativeFiles: true } as const;
const path = "/api/method/qm_raven.api.dispatch";

export function ravenInbound(
  exists: (account: string) => Promise<boolean>,
  dispatch: Parameters<typeof signedGenericChatHandler>[1],
) {
  return async (
    account: string | undefined,
    timestamp: string | undefined,
    signature: string | undefined,
    body: string,
  ) => {
    const refused = { status: 401, body: { error: "unauthorized" } };
    if (!isTenantId(account) || !(await exists(account))) return refused;
    return inTenant(account, async () => {
      const { raven, serving } = tenantSettings(account);
      if (!raven || serving === false) return refused;
      return signedGenericChatHandler(raven.signingSecret, (event, at) => {
        if (
          !event ||
          typeof event !== "object" ||
          !("account" in event) ||
          event.account !== account ||
          "origin" in event
        )
          return Promise.resolve(refused);
        return dispatch(event, at);
      })(timestamp, signature, body);
    });
  };
}

export function createRavenClient(send: AddressFetch = publicFetch): GenericChatClient {
  async function call(account: string, operation: string, data: object) {
    const { raven, serving } = tenantSettings(account);
    if (!raven || serving === false) throw new GenericChatHttpError(403, "Raven is not bound to this workspace");
    const body = JSON.stringify({ operation, data });
    const at = String(Math.floor(Date.now() / 1000));
    const res = await send(raven.site + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(GENERIC_CHAT_CLAIM_MS / 4),
      headers: {
        "content-type": "application/octet-stream",
        authorization: "token " + raven.token,
        [ACCOUNT_HEADER]: account,
        [TIMESTAMP_HEADER]: at,
        [SIGNATURE_HEADER]: signGenericChatRequest(raven.signingSecret, at, account, path, body),
      },
      body,
    });
    if (!res.ok) throw new GenericChatHttpError(res.status, "Raven " + operation + " failed");
    return z.object({ message: z.record(z.string(), z.unknown()) }).parse(await res.json()).message;
  }
  return {
    ...RAVEN_HOST,
    post: (account, { files, ...message }) =>
      call(account, "post", {
        ...message,
        files: files?.map(({ name, file }) => ({ name, content: file.toString("base64") })),
      }),
    update: (account, message) => call(account, "update", message),
    delete: (account, message) => call(account, "delete", message),
    pin: (account, message) => call(account, "pin", message),
    typing: (account, state) => call(account, "typing", state),
    react: (account, message, change) => call(account, "react", { ...message, ...change }),
    async downloadFile(account, file) {
      const result = await call(account, "download", { message_id: file.id });
      return Buffer.from(z.string().parse(result.content), "base64");
    },
  };
}
