import assert from "node:assert/strict";
import test from "node:test";
import { browserEnv } from "./browser-env.ts";

test("native QM sidebar switches SX projects without opening a stale conversation or calling the QM runtime", async () => {
  const slow = Promise.withResolvers<Response>();
  const requested = Promise.withResolvers<void>();
  const operations: string[] = [];
  const env = await browserEnv({
    dom: { url: "http://localhost/settings/history" },
    html: '<!doctype html><div id="app"></div>',
    fetch: async (input, init) => {
      const path = String(input);
      operations.push(path);
      const project = new Headers(init?.headers).get("X-SX-Project-Id");
      if (path === "/sx/me")
        return Response.json({
          user: "tester",
          projects: ["Operations", "Support"].map((id) => ({
            id,
            displayName: id,
            organizationSlug: "company",
            slug: id.toLowerCase(),
          })),
        });
      if (path === "/sx/ListAgentSummaries")
        return Response.json({
          agents: [{ agentId: project, name: project + " agent", now: { state: "AGENT_NOW_STATE_IDLE" } }],
        });
      if (path === "/sx/ListAgentSessions" && project === "Operations") {
        requested.resolve();
        return slow.promise;
      }
      if (path === "/sx/ListAgentSessions" || path === "/sx/ListAgentAttention") return Response.json({});
      throw new Error("Unexpected route " + path);
    },
  });
  try {
    const { bootSx } = await env.vite.ssrLoadModule("/src/sx-shell.ts");
    const ready = bootSx();
    await requested.promise;
    const picker = document.querySelector<HTMLSelectElement>('select[aria-label="Project"]')!;
    picker.value = "Support";
    picker.dispatchEvent(new env.win.Event("change"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    slow.resolve(
      Response.json({
        sessions: [{ agentId: "Operations", title: "Private", sessionId: "old", updatedAt: "2026-12-01T00:00:00Z" }],
      }),
    );
    await ready;
    assert.equal(document.querySelector(".chat-title")?.textContent, "Support agent");
    assert.equal(document.querySelector(".bot-contact-name")?.textContent?.trim(), "Support agent");
    assert.equal(document.querySelector(".session-row"), null);
    assert.equal(new URL(location.href).searchParams.get("project"), "Support");
    assert.ok(operations.every((p) => p.startsWith("/sx/")));
    assert.ok(!operations.includes("/sx/QueueAgentInput"));
  } finally {
    await env.close();
  }
});

test("an interrupted send reuses its SX receipt key until the request is confirmed", async () => {
  const keys: string[] = [];
  const env = await browserEnv({
    fetch: async (input, init) => {
      assert.equal(String(input), "/sx/QueueAgentInput");
      const { requestKey, input: message } = JSON.parse(String(init?.body));
      assert.deepEqual(message, { text: "status" });
      keys.push(requestKey);
      if (keys.length === 1) throw new Error("Disconnected");
      return Response.json({ receipt: { sessionId: "thread", state: "DELIVERY_STATE_QUEUED", requestKey } });
    },
  });
  try {
    const { sx } = await env.vite.ssrLoadModule("/src/sx-api.ts");
    const send = (key: string) => sx.send("project", { agentId: "chief" }, "status", key);
    await assert.rejects(send("original"), /Disconnected/);
    assert.equal((await send("retry")).status, "Queued");
    assert.equal((await send("another")).inputId, "another");
    assert.deepEqual(keys, ["original", "original", "another"]);
  } finally {
    await env.close();
  }
});

test("SX text fragments preserve Markdown and project links on each side of a tool call", async () => {
  const card = "00000000-1111-2222-3333-444444444444";
  const env = await browserEnv({
    fetch: async (input) => {
      const project = { id: "id", displayName: "Team", organizationSlug: "company", slug: "team" };
      if (input === "/sx/me") return Response.json({ projects: [project], user: "tester" });
      if (input === "/sx/GetAgentSession")
        return Response.json({
          session: { sessionId: "s", agentId: "a", title: "Brief", updatedAt: "2026-12-01T00:00:00Z" },
        });
      assert.equal(input, "/sx/ListAgentSessionMessages");
      const parts = [
        { text: { text: "**Do" } },
        { text: { text: "ne** [Work](card:" } },
        { text: { text: card + ")" } },
        { toolCall: { toolName: "check", callId: "1" } },
        { text: { text: "After" } },
      ];
      const messages = [
        { messageId: "msg", role: "CONVERSATION_ROLE_ASSISTANT", createdAt: "2026-12-01T00:00:00Z", parts },
      ];
      return Response.json({ page: { messages } });
    },
  });
  try {
    const { sx } = await env.vite.ssrLoadModule("/src/sx-api.ts");
    await sx.me();
    const { messages } = await sx.messages("id", "s");
    const parts = messages[0].parts;
    assert.equal(parts.length, 3);
    assert.equal(
      parts[0].text,
      "**Done** [Work](https://app.sentientx.io/p/company/team/loop/board?card=" + card + ")",
    );
    assert.equal(parts[1].kind, "tool");
    assert.equal(parts[2].text, "After");
  } finally {
    await env.close();
  }
});

async function bootWithRefresh(boot: () => Promise<void>) {
  let refresh!: () => void;
  const original = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    if (ms === 30_000) refresh = fn;
    else return original(fn, ms);
  }) as typeof setInterval;
  try {
    await boot();
    return refresh;
  } finally {
    globalThis.setInterval = original;
  }
}

test("scheduled replies and pending requests update without resetting older pages or the draft", async () => {
  let phase = 0;
  const late = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  const reads: string[] = [];
  const session = (id: string, answer?: string) => ({
    agentId: "chief",
    sessionId: id,
    title: "Scheduled check",
    updatedAt: "2026-12-22T03:35:00Z",
    start: "AGENT_SESSION_START_SCHEDULE",
    answer,
  });
  const card = (itemId: string) => ({ itemId, card: { title: itemId }, createdAt: "2026-12-22T03:35:00Z" });
  const env = await browserEnv({
    dom: { url: "http://localhost/settings/history?session=new" },
    html: '<!doctype html><div id="app"></div>',
    fetch: async (input, init) => {
      const path = String(input);
      reads.push(path);
      const data = JSON.parse(String(init?.body));
      if (path === "/sx/me")
        return Response.json({
          user: "owner",
          projects: [{ id: "p", displayName: "Platform", organizationSlug: "org", slug: "p" }],
        });
      if (path === "/sx/ListAgentSummaries")
        return Response.json({ agents: [{ agentId: "chief", name: "Chief of Staff" }] });
      if (path === "/sx/ListAgentSessions") {
        if (phase === 2) {
          entered.resolve();
          return late.promise;
        }
        if (phase === 4 && !data.beforeSessionId)
          return Response.json({ sessions: [session("newest", "New")], nextBeforeSessionId: "newest" });
        if (phase === 4 && data.beforeSessionId === "newest")
          return Response.json({ sessions: [session("today", "Done")], nextBeforeSessionId: "today" });
        if (data.beforeSessionId) return Response.json({ sessions: [session("old", "Yesterday")] });
        return Response.json({
          sessions: [session("today", phase ? "**Done**\n- [Rig 2](card:abc) back" : undefined)],
          nextBeforeSessionId: "today",
        });
      }
      if (path === "/sx/ListAgentAttention")
        return Response.json(
          data.beforeCursor
            ? { items: [card("Older")] }
            : { items: [card(phase === 3 ? "New" : "Resolved")], nextBeforeCursor: "more" },
        );
      throw new Error("Unexpected route " + path);
    },
  });
  try {
    const { bootSx } = await env.vite.ssrLoadModule("/src/sx-shell.ts");
    const refresh = await bootWithRefresh(bootSx);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const button = (label: string) =>
      Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label)!;
    const draft = document.querySelector<HTMLTextAreaElement>("textarea")!;
    draft.value = "Keep this draft";
    draft.dispatchEvent(new env.win.Event("input"));
    assert.equal(document.querySelector(".sx-preview"), null);
    button("Older sessions").click();
    await settle();
    phase = 1;
    refresh();
    await settle();
    assert.match(document.querySelector(".session")!.textContent!, /Scheduled reply/);
    assert.match(document.querySelector(".sx-preview")!.textContent!, /Done.*Rig 2 back/);
    assert.equal(document.querySelectorAll(".session-row").length, 2);
    assert.match(document.querySelectorAll(".session-row")[1].textContent!, /Yesterday/);
    phase = 4;
    refresh();
    await settle();
    assert.deepEqual(
      [...document.querySelectorAll(".sx-preview")].map((el) => el.textContent),
      ["New", "Done", "Yesterday"],
    );
    phase = 2;
    refresh();
    await entered.promise;
    button("Requests").click();
    await settle();
    button("More requests").click();
    await settle();
    phase = 3;
    refresh();
    await settle();
    late.resolve(Response.json({ sessions: [session("stale", "Stale result")] }));
    await settle();
    assert.deepEqual(
      [...document.querySelectorAll(".sx-request b")].map((el) => el.textContent),
      ["New", "Older"],
    );
    assert.equal(document.querySelector("textarea"), draft);
    assert.equal(draft.value, "Keep this draft");
    assert.ok(
      reads.every((path) =>
        ["/sx/me", "/sx/ListAgentSummaries", "/sx/ListAgentSessions", "/sx/ListAgentAttention"].includes(path),
      ),
    );
  } finally {
    await env.close();
  }
});

test("a successful list refresh cannot hide a stale roster and a recovered roster clears its own warning", async () => {
  let fail = false;
  const slow = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  const env = await browserEnv({
    dom: { url: "http://localhost/settings/history?session=new" },
    html: '<!doctype html><div id="app"></div>',
    fetch: async (input) => {
      if (input === "/sx/me")
        return Response.json({
          user: "owner",
          projects: [{ id: "p", displayName: "Platform", organizationSlug: "org", slug: "p" }],
        });
      if (input === "/sx/ListAgentSummaries")
        return fail
          ? Response.json({ message: "Roster unavailable" }, { status: 503 })
          : Response.json({ agents: [{ agentId: "chief", name: "Chief of Staff" }] });
      if (input === "/sx/ListAgentSessions") {
        if (fail) {
          entered.resolve();
          return slow.promise;
        }
        return Response.json({});
      }
      throw new Error("Unexpected route " + input);
    },
  });
  try {
    const { bootSx } = await env.vite.ssrLoadModule("/src/sx-shell.ts");
    const refresh = await bootWithRefresh(bootSx);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const draft = document.querySelector("textarea")!;
    draft.value = "Keep this draft";
    draft.dispatchEvent(new env.win.Event("input"));
    fail = true;
    refresh();
    await entered.promise;
    await settle();
    slow.resolve(
      Response.json({
        sessions: [{ sessionId: "id", agentId: "chief", title: "Fresh session", updatedAt: "2026-12-22T03:35:00Z" }],
      }),
    );
    await settle();
    assert.match(document.querySelector(".session")!.textContent!, /Fresh session/);
    assert.match(document.querySelector(".sx-list")!.textContent!, /Roster unavailable/);
    document.querySelector<HTMLButtonElement>(".resource-tabs button")!.click();
    assert.match(document.querySelector(".sx-list")!.textContent!, /Roster unavailable/);
    fail = false;
    refresh();
    await settle();
    assert.doesNotMatch(document.querySelector(".sx-list")!.textContent!, /Roster unavailable/);
    assert.equal(document.querySelector("textarea"), draft);
    assert.equal(draft.value, "Keep this draft");
  } finally {
    await env.close();
  }
});

test("bot header cancels a foreground load and keeps the restored Requests tab usable", async () => {
  const late = Promise.withResolvers<Response>();
  const requested = Promise.withResolvers<void>();
  let attempts = 0;
  const env = await browserEnv({
    dom: { url: "http://localhost/settings/history?session=new" },
    html: '<!doctype html><div id="app"></div>',
    fetch: async (path) => {
      if (path === "/sx/me")
        return Response.json({
          user: "owner",
          projects: [{ id: "p", displayName: "Platform", organizationSlug: "org", slug: "p" }],
        });
      if (path === "/sx/ListAgentSummaries")
        return Response.json({ agents: [{ agentId: "chief", name: "Chief of Staff" }] });
      if (path === "/sx/ListAgentSessions") return Response.json({});
      if (path === "/sx/ListAgentAttention") {
        if (++attempts === 1) {
          requested.resolve();
          return late.promise;
        }
        return Response.json({
          items: [{ itemId: "new", card: { title: "Current request" }, createdAt: "2026-12-22T03:35:00Z" }],
        });
      }
      throw new Error("Unexpected route " + path);
    },
  });
  try {
    const { bootSx } = await env.vite.ssrLoadModule("/src/sx-shell.ts");
    await bootSx();
    const tab = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(".resource-tabs button")].find(
        (b) => b.textContent?.trim() === label,
      )!;
    const draft = document.querySelector("textarea")!;
    draft.value = "Unsent";
    draft.dispatchEvent(new env.win.Event("input"));
    tab("Requests").click();
    await requested.promise;
    assert.equal(tab("Requests").disabled, true);
    document.querySelector<HTMLElement>(".sx-list .bot-contact-name")!.click();
    assert.equal(tab("Bots").getAttribute("aria-pressed"), "true");
    assert.equal(tab("Requests").disabled, false);
    tab("Requests").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(document.querySelector(".sx-request b")?.textContent, "Current request");
    late.resolve(Response.json({ message: "Old request failed" }, { status: 503 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(document.querySelector(".sx-request b")?.textContent, "Current request");
    assert.equal(document.querySelector(".sx-list [role=alert]"), null);
    assert.equal(tab("Sessions").disabled, false);
    assert.equal(document.querySelector("textarea"), draft);
    assert.equal(draft.value, "Unsent");
  } finally {
    await env.close();
  }
});
