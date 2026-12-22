import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";
import { json, readBody, sendBuffered, PayloadTooLargeError } from "../../chassis/src/http.ts";
import { cardPage, LOCK_ICON, CARD_SCENE_PATH, serveCardScene } from "./pages.ts";
import { randomToken, readCookie, setCookie as sessionCookie } from "./session.ts";

const auth = "https://auth.sentientx.io";
const agents = "https://autonomy.sentientx.io/sentientx.sx.autonomy.agents.v1.AgentService/";
const projects = auth + "/sentientx.sx.platform.auth.v1.OrganizationService/ListProjects";
const web = new URL("../../web-ui/dist-web/", import.meta.url);
const cookie = "__Host-qm-sx";
const connect = { "Content-Type": "application/json", "Connect-Protocol-Version": "1" };
const allowed = new Set([
  "ListAgentSummaries",
  "ListAgentSessions",
  "GetAgentSession",
  "ListAgentSessionMessages",
  "ListAgentSessionEvents",
  "ListAgentAttention",
  "GetAgentInput",
  "ListAgentInputs",
  "QueueAgentInput",
  "CancelAgentTurn",
  "ResolveAgentQuestion",
]);
const types = new Map(
  Object.entries({
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".png": "image/png",
    ".gif": "image/gif",
    ".jpg": "image/jpeg",
    ".wasm": "application/wasm",
    ".json": "application/json",
  }),
);

type Login = { expires: number; device: string; next: number; interval: number };
type Account = { expires: number; key: string; user: string };
function setCookie(res: ServerResponse, id: string, age: number) {
  res.setHeader("Set-Cookie", sessionCookie(cookie, id, { secure: true, maxAge: age }));
}

function signIn(res: ServerResponse) {
  sendBuffered(
    res,
    200,
    { "Content-Type": "text/html; charset=utf-8" },
    cardPage({
      title: "Sign in",
      heading: "Sign in to QM",
      msg: "Use your SentientX account to open your agents and their conversations.",
      icon: LOCK_ICON,
      actions: '<button class="btn" type="button" id="begin">Sign in with SX</button><script src="/login.js"></script>',
      help: "Confirm the code in SentientX, then return to this tab.",
    }),
  );
}

async function sxFetch(url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(35000) });
}
async function revoke(key: string) {
  const r = await sxFetch(auth + "/api/auth/credentials/current", {
    method: "DELETE",
    headers: { Authorization: "Bearer " + key },
  });
  if (!r.ok && r.status !== 401) throw new Error("Could not revoke SX login");
}

function fields(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid SX response");
  return value as Record<string, unknown>;
}

async function forward(res: ServerResponse, r: Response) {
  if (!r.ok) {
    const error = await r
      .json()
      .then(fields)
      .catch(() => null);
    return json(res, r.status, {
      message: typeof error?.message === "string" ? error.message : "SX rejected the request (" + r.status + ").",
    });
  }
  json(res, 200, await r.json());
}

async function asset(res: ServerResponse, path: string) {
  if (path === CARD_SCENE_PATH) return serveCardScene(res);
  if (path === "/manifest.webmanifest") return json(res, 200, { name: "QM", start_url: "/", display: "standalone" });
  let name: URL | undefined;
  if (path === "/login.js") name = new URL("./sx-login.js", import.meta.url);
  else if (["/brand-mark.svg", "/favicon.svg", "/favicon.ico"].includes(path)) name = new URL("brand-mark.svg", web);
  else if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(path)) name = new URL(path.slice(1), web);
  const type = name && types.get(extname(name.pathname));
  if (!name || !type) return json(res, 404, { message: "Not found" });
  const bytes = await readFile(name).catch(() => null);
  if (!bytes) return json(res, 404, { message: "Not found" });
  if (path.startsWith("/assets/")) res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  if (type.startsWith("text/")) return sendBuffered(res, 200, { "Content-Type": type }, bytes.toString());
  res.writeHead(200, { "Content-Type": type });
  res.end(bytes);
}

export function sxServer(origin: string, owner: string) {
  if (!origin.startsWith("https://") || new URL(origin).origin !== origin || !owner)
    throw new Error("Configure PUBLIC_WEB_URL and SX_OWNER_ID");
  const sessions = new Map<string, Login | Account>();
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:",
    );
    if ("https://" + req.headers.host !== origin) return json(res, 403, { message: "Wrong host" });
    const path = req.url?.split("?")[0] ?? "";
    const now = Date.now();
    for (const [k, v] of sessions) if (v.expires <= now) sessions.delete(k);
    const id = readCookie(req.headers.cookie, cookie) ?? "";
    const current = sessions.get(id);
    const account = current && "key" in current ? current : undefined;
    if (req.method === "GET") {
      if (path === "/" || path === "/login" || path === "/settings/history" || path === "/settings/onboarding") {
        if (!account) return signIn(res);
        if (path === "/login") {
          res.writeHead(303, { location: "/" });
          res.end();
          return;
        }
        const page = await readFile(new URL("index.html", web), "utf8");
        return sendBuffered(
          res,
          200,
          { "Content-Type": "text/html; charset=utf-8" },
          page.replace("<head>", '<head><meta name="sx-backend" content="enabled">'),
        );
      }
      return asset(res, path);
    }
    if (req.method !== "POST" || req.headers.origin !== origin || req.headers["content-type"] !== "application/json")
      return json(res, 403, { message: "Only same-origin requests are allowed." });
    if (path === "/login/begin" && !account) {
      if (sessions.size >= 128) return json(res, 429, { message: "Too many active sign-ins." });
      const r = await sxFetch(auth + "/api/auth/device/authorizations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "QM on " + new URL(origin).hostname }),
      });
      if (!r.ok) return json(res, r.status, { message: "SX sign-in unavailable. Try again shortly." });
      const data = fields(await r.json());
      if (
        typeof data.device_code !== "string" ||
        typeof data.user_code !== "string" ||
        typeof data.interval !== "number" ||
        data.interval < 1 ||
        typeof data.expires_in !== "number" ||
        data.expires_in < 1
      )
        throw new Error("Invalid device grant");
      const handle = randomToken();
      if (current) sessions.delete(id);
      sessions.set(handle, {
        device: data.device_code,
        expires: now + 1000 * data.expires_in,
        interval: data.interval,
        next: now + 1000 * data.interval,
      });
      setCookie(res, handle, data.expires_in);
      return json(res, 200, { code: data.user_code, interval: data.interval });
    }
    if (path === "/login/check" && current && "device" in current) {
      if (current.next > now) return json(res, 202, { interval: Math.max(1, Math.ceil((current.next - now) / 1000)) });
      current.next = now + 35000;
      const r = await sxFetch(auth + "/api/auth/device/token/expiring", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: current.device, credential_ttl_s: 86400 }),
      });
      if (r.status === 202 || r.status === 429) {
        if (r.status === 429) current.interval = Math.min(60, current.interval + 5);
        current.next = Date.now() + current.interval * 1000;
        return json(res, 202, { interval: current.interval });
      }
      sessions.delete(id);
      if (!r.ok) return json(res, 401, { message: "Sign-in expired. Start again." });
      const token = fields(await r.json());
      const key = token.access_token;
      if (typeof key !== "string" || !key) return json(res, 401, { message: "SX rejected sign-in." });
      if (typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer") {
        await revoke(key);
        return json(res, 401, { message: "SX rejected sign-in." });
      }
      let identity: Record<string, unknown> | null;
      try {
        const info = await sxFetch(auth + "/api/auth/session", { headers: { Authorization: "Bearer " + key } });
        identity = info.ok ? fields(fields(await info.json()).principal) : null;
      } catch {
        await revoke(key);
        return json(res, 502, { message: "Could not verify your SX account. Start sign-in again." });
      }
      const expires = Math.min(
        typeof token.expires_at === "string" ? Date.parse(token.expires_at) : 0,
        Date.now() + 86400000,
      );
      if (
        res.destroyed ||
        identity?.id !== owner ||
        identity.kind !== "user" ||
        typeof identity.subject !== "string" ||
        !identity.subject ||
        !(expires > Date.now())
      ) {
        await revoke(key);
        if (res.destroyed) return;
        return json(res, 403, { message: "This SX account is not enabled here." });
      }
      const handle = randomToken();
      sessions.set(handle, { key, user: identity.subject, expires });
      setCookie(res, handle, Math.floor((expires - Date.now()) / 1000));
      return json(res, 200, { ok: true });
    }
    if (!account) return json(res, 401, { message: "Sign in to SX." });
    if (path === "/sx/logout") {
      sessions.delete(id);
      setCookie(res, "", 0);
      try {
        await revoke(account.key);
      } catch {
        return json(res, 502, { message: "Signed out locally. SX could not confirm credential revocation." });
      }
      return json(res, 200, { ok: true });
    }
    const method = path.slice(4);
    if (!path.startsWith("/sx/") || !(method === "me" || allowed.has(method)))
      return json(res, 404, { message: "Unsupported action" });
    const project = req.headers["x-sx-project-id"];
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]);
    let response: Response;
    if (method === "me") {
      response = await fetch(projects, {
        method: "POST",
        headers: { ...connect, Authorization: "Bearer " + account.key },
        body: "{}",
        redirect: "error",
        signal,
      });
      if (response.ok)
        return json(res, 200, { projects: fields(await response.json()).projects ?? [], user: account.user });
    } else {
      if (typeof project !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(project))
        return json(res, 400, { message: "Choose an SX project." });
      const body = await readBody(req, 180000);
      const input = JSON.parse(body);
      if (!input || typeof input !== "object" || Array.isArray(input))
        return json(res, 400, { message: "Invalid request." });
      if (
        method === "QueueAgentInput" &&
        (!input.input ||
          typeof input.input.text !== "string" ||
          Object.keys(input.input).some((k) => k !== "text") ||
          Object.keys(input).some((k) => !["input", "requestKey", "agentId", "sessionId", "cardReply"].includes(k)))
      )
        return json(res, 400, { message: "Send a text instruction." });
      response = await fetch(agents + method, {
        method: "POST",
        headers: { ...connect, "X-API-Key": account.key, "X-SX-Project-Id": project },
        body,
        redirect: "error",
        signal,
      });
    }
    if (response.status === 401) {
      sessions.delete(id);
      setCookie(res, "", 0);
    }
    return forward(res, response);
  }
  return createServer((req, res) => {
    void handle(req, res).catch((e) => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (e instanceof SyntaxError || e instanceof PayloadTooLargeError)
        return json(res, 400, { message: "Invalid request." });
      json(res, 502, { message: "Could not reach SX. Check the conversation before retrying." });
    });
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  sxServer(process.env.PUBLIC_WEB_URL ?? "", process.env.SX_OWNER_ID ?? "").listen(8000, "0.0.0.0");
}
