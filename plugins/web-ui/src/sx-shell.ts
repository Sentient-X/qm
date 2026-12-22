import { closeSidebarOnNarrowView, mountShellFrame } from "./shell";
import { html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { Archive, ChevronDown, LogOut, MessageSquare, Plus, RefreshCw, Search } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { botAvatarTpl, botState, botTintStyle } from "./bot-presence";
import { botContactRow } from "./bot-sidebar";
import { plainText, whenLabel } from "./chat-row";
import { icon } from "./icons";
import { sx, type SxAgent, type SxAttention, type SxSession } from "./sx-api";
import { createSxChat } from "./sx-chat";
import { tip } from "./tooltip";
import "./sx-shell.css";

const views = ["Bots", "Sessions", "Requests"] as const;
type View = (typeof views)[number];

function agentRow(agent: SxAgent, agents: SxAgent[], active: boolean, open: () => void) {
  const teammate = agents.find((a) => a.id === agent.waitingOnAgentId);
  const state = botState(
    agent.status === "Working",
    agent.status === "Waiting on person",
    agent.status === "Idle" && Boolean(agent.nextRunAt),
  );
  const subject = [teammate?.name, agent.subject].filter(Boolean).join(" · ") || agent.role;
  return botContactRow({
    key: agent.id,
    name: agent.name,
    status: agent.status,
    active,
    open,
    avatar: botAvatarTpl(agent, 40, state),
    tint: botTintStyle(agent),
    at: agent.lastRunAt ? Date.parse(agent.lastRunAt) : undefined,
    preview: html`<b class="bot-contact-lead ${state === "waiting" ? "needs-you" : ""}">${agent.status}</b
      >${subject ? " · " + subject : ""}`,
  });
}

export async function bootSx() {
  const { main, top, list, footer } = mountShellFrame();
  top.classList.add("sx-nav");
  list.classList.add("sx-list");
  footer.classList.add("sx-user");
  const panel = document.createElement("div");
  panel.className = "sx-chat-host";
  main.replaceChildren(panel);
  panel.textContent = "Loading QM…";
  const account = await sx.me().catch((error: unknown) => {
    panel.replaceChildren();
    render(
      html`<div class="empty compact" role="alert">
        ${errMessage(error)} <button class="btn" @click=${() => location.reload()}>Try again</button>
      </div>`,
      panel,
    );
  });
  if (!account) return;
  const { projects, user } = account;
  let projectId = "";
  let agents: SxAgent[] = [];
  let selected: SxAgent | undefined;
  let sessionId: string | undefined;
  let sessions: SxSession[] = [];
  let requests: SxAttention[] = [];
  let older: string | undefined, more: string | undefined;
  let epoch = 0;
  let rosterRequest = 0;
  let pageRequest = 0;
  let refreshing = false;
  const depth = { Sessions: 1, Requests: 1 };
  let showingChat = false;
  const chat = createSxChat(panel, (id) => {
    if (sessionId !== id) show(id, id !== undefined && !sessionId);
    if (id) {
      void refresh();
      if (view === "Sessions") void loadPage("Sessions");
    }
  });
  let view: View = location.pathname === "/settings/history" ? "Sessions" : "Bots";
  let query = "";
  let loading = false;
  let pageError = "";
  let rosterError = "";
  let pendingRoute: URLSearchParams | undefined;

  function notice(message: string) {
    chat.close();
    showingChat = false;
    panel.replaceChildren();
    const label = document.createElement("div");
    label.className = "empty compact";
    label.textContent = message;
    panel.append(label);
  }

  function failure(e: unknown, roster = false) {
    const message = errMessage(e);
    if (roster) rosterError = message;
    else pageError = message;
    if (!showingChat) notice(message);
    draw();
  }

  function show(next?: string, replace = false) {
    if (!selected) return;
    const agent = selected;
    const row = sessions.find((s) => s.id === next);
    const url = new URL(location.href);
    url.search = new URLSearchParams({ project: projectId, agent: agent.id, session: next ?? "new" }).toString();
    if (replace || location.href === url.href) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
    document.title = [row?.title, agent.name, "QM"].filter(Boolean).join(" · ");
    showingChat = true;
    sessionId = next;
    chat.open(projectId, agent, sessionId, row);
    closeSidebarOnNarrowView();
    draw();
  }

  async function loadPage(kind: "Sessions" | "Requests", append = false, background = false) {
    if (!selected || loading || (background && refreshing)) return;
    const started = epoch;
    const request = ++pageRequest;
    const current = () => started === epoch && request === pageRequest;
    const project = projectId;
    const agent = selected.id;
    refreshing = background;
    loading = !background;
    if (!background) {
      pageError = "";
      draw();
    }
    async function read<T extends { id: string }>(
      rows: T[],
      before: string | undefined,
      fetchPage: (cursor?: string) => Promise<{ items: T[]; next?: string }>,
    ) {
      const result = new Map((append ? rows : []).map((row) => [row.id, row]));
      let next = append ? before : undefined;
      const pages = append ? 1 : depth[kind];
      const seen = new Set<string>();
      for (let pageNumber = 1; ; pageNumber++) {
        const page = await fetchPage(next);
        if (!current()) return;
        for (const item of page.items) result.set(item.id, item);
        next = page.next;
        if (!next || !page.items.length) break;
        if (seen.has(next)) throw new Error("SX returned the same page twice.");
        seen.add(next);
        const shifted = pages > 1 && rows.length && !result.has(rows[rows.length - 1].id);
        if (pageNumber >= pages + (shifted ? 1 : 0)) break;
      }
      return { rows: [...result.values()], next };
    }
    try {
      if (kind === "Sessions") {
        const result = await read(sessions, older, async (before) => {
          const page = await sx.sessions(project, agent, before);
          return { items: page.sessions, next: page.next };
        });
        if (!result || !current()) return;
        sessions = result.rows;
        older = result.next;
      } else {
        const result = await read(requests, more, (before) => sx.attention(project, agent, before));
        if (!result || !current()) return;
        requests = result.rows;
        more = result.next;
      }
      if (append) depth[kind]++;
      pageError = "";
    } catch (e) {
      if (current()) failure(e);
    } finally {
      if (current()) {
        loading = refreshing = false;
        draw();
      }
    }
  }

  async function choose(agent: SxAgent, initial?: string, replace = false) {
    const started = ++epoch;
    selected = agent;
    sessions = [];
    requests = [];
    depth.Sessions = depth.Requests = 1;
    sessionId = more = older = undefined;
    loading = refreshing = false;
    query = "";
    notice("Loading conversations…");
    await loadPage("Sessions");
    if (started !== epoch || pageError) return;
    const pick = initial ?? agent.sessionId ?? sessions.find((s) => !s.archived)?.id;
    show(pick === "new" ? undefined : pick, replace);
    if (view === "Requests") void loadPage(view);
  }

  async function refresh(params?: URLSearchParams, replace = false) {
    if (params) {
      pendingRoute = params;
      ++epoch;
      selected = undefined;
      agents = [];
      rosterError = pageError = query = "";
      loading = refreshing = false;
      const requested = params.get("project");
      const project = requested ? projects.find((p) => p.id === requested) : projects[0];
      projectId = project?.id ?? "";
      notice(project ? "Loading bots…" : "Project unavailable.");
      draw();
    }
    const current = ++rosterRequest;
    if (!projectId) return;
    try {
      const entries = await sx.agents(projectId);
      if (current !== rosterRequest) return;
      agents = entries;
      params ??= pendingRoute;
      pendingRoute = undefined;
      rosterError = "";
      if (params) {
        const requested = params.get("agent");
        const agent = requested ? agents.find((a) => a.id === requested) : agents[0];
        if (agent) await choose(agent, params.get("session") ?? undefined, replace);
        else notice(requested ? "This bot is unavailable." : "No bots in this project.");
      } else if (selected) {
        const active = agents.find((a) => a.id === selected?.id);
        if (!active) {
          ++epoch;
          loading = false;
          notice("This bot is unavailable.");
          view = "Bots";
        }
        selected = active;
      }
      draw();
    } catch (e) {
      if (current === rosterRequest) failure(e, true);
    }
  }

  function switchView(next: View) {
    view = next;
    query = "";
    list.scrollTop = 0;
    if (view === "Bots") {
      ++pageRequest;
      loading = refreshing = false;
      pageError = "";
      draw();
    } else if (selected) void loadPage(view);
  }

  function conversation(s: SxSession) {
    const preview = s.scheduled && s.answer ? plainText(s.answer.slice(0, 512)).replace(/\s+/g, " ").trim() : "";
    const title = s.title || s.ask || "Conversation";
    return html`<div class="session-row ${s.id === sessionId ? "active" : ""}">
      <button
        type="button"
        class="session"
        aria-current=${s.id === sessionId ? "page" : nothing}
        @click=${() => show(s.id)}
        ${tip(preview ? title + " · " + preview : title)}
      >
        <span class="row-lead">${icon(s.archived ? Archive : MessageSquare, 15)}</span>
        <span class="tl" dir="auto">
          ${preview ? html`<strong>Scheduled reply</strong><span class="sx-preview">${preview}</span>` : title}
        </span>
        <time class="row-when" datetime=${s.updatedAt}>${whenLabel(Date.parse(s.updatedAt))}</time>
      </button>
    </div>`;
  }

  function attention(item: SxAttention) {
    return html`<article class="sx-request">
      <span class="bot-contact-when"
        >${item.kind === "card" ? "Board card" : "Question"} · ${whenLabel(Date.parse(item.createdAt))}</span
      >
      <b>${item.title}</b>
      ${item.reason ? html`<span>${item.reason}</span>` : nothing}
      <div>
        ${item.sessionId ? html`<button class="btn" @click=${() => show(item.sessionId)}>Open chat</button>` : nothing}
        ${item.href?.startsWith("https://") ? html`<a class="btn" target="_blank" rel="noopener noreferrer" href=${item.href}>Open in SX</a>` : nothing}
      </div>
    </article>`;
  }

  function bots() {
    const term = query.trim().toLowerCase();
    const people = agents.filter((a) => [a.name, a.role, a.subject, a.status].join(" ").toLowerCase().includes(term));
    const rows = repeat(
      people,
      (a) => a.id,
      (a) =>
        agentRow(a, agents, selected?.id === a.id, () =>
          selected?.id === a.id && showingChat ? closeSidebarOnNarrowView() : void choose(a),
        ),
    );
    const search = (e: Event) => {
      query = (e.target as HTMLInputElement).value;
      draw();
    };
    return html`
      <div class="list-search">
        ${icon(Search, 15)}
        <input type="search" aria-label="Search bots" placeholder="Search bots" .value=${query} @input=${search} />
        <button
          type="button"
          class="icon-btn"
          aria-label="Refresh bots"
          ${tip("Refresh bots")}
          @click=${() => void refresh()}
        >
          ${icon(RefreshCw, 14)}
        </button>
      </div>
      <div class="bot-contacts">${rows}</div>
      ${query && !people.length ? html`<div class="empty compact">No matching bots.</div>` : nothing}
    `;
  }

  function sidebar() {
    if (view === "Bots") return bots();
    if (!selected) return nothing;
    const kind = view;
    const history = kind === "Sessions";
    const questions = requests.filter((r) => r.kind === "question");
    const cards = requests.filter((r) => r.kind === "card");
    const rows = history ? sessions.map(conversation) : [...questions, ...cards].map(attention);
    const summary = [
      questions.length === 1 ? "1 question" : questions.length + " questions",
      cards.length === 1 ? "1 card" : cards.length + " cards",
    ].join(" · ");
    const empty = history ? "No sessions yet." : "No outstanding requests.";
    const next = history ? older : more;
    return html`
      ${agentRow(selected, agents, false, () => switchView("Bots"))}
      ${history ? html`<button class="navrow" type="button" @click=${() => show()}>${icon(Plus, 17)}New chat</button>` : nothing}
      ${!history && rows.length ? html`<div class="sx-counts">${summary}${next ? " loaded" : ""}</div>` : nothing}
      ${rows}
      ${
        next
          ? html`<button class="archived-toggle" ?disabled=${loading} @click=${() => void loadPage(kind, true)}>
              ${icon(ChevronDown, 15)}${history ? "Older sessions" : "More requests"}
            </button>`
          : nothing
      }
      ${!rows.length && !loading && !pageError && !rosterError ? html`<div class="empty compact">${empty}</div>` : nothing}
    `;
  }

  function changeProject(event: Event) {
    view = "Bots";
    void refresh(new URLSearchParams({ project: (event.target as HTMLSelectElement).value }));
  }

  function draw() {
    const tabs = views.map(
      (v) =>
        html`<button
          type="button"
          class=${v === view ? "active" : ""}
          aria-pressed=${v === view}
          ?disabled=${loading || (!selected && v !== "Bots")}
          @click=${() => switchView(v)}
        >
          ${v}
        </button>`,
    );
    render(
      html`
        <select aria-label="Project" @change=${changeProject}>
          ${!projectId ? html`<option value="" disabled selected>Choose a project</option>` : nothing}
          ${projects.map((p) => html`<option value=${p.id} .selected=${p.id === projectId}>${p.name}</option>`)}
        </select>
        <nav class="resource-tabs" aria-label="Agent activity">${tabs}</nav>
      `,
      top,
    );
    render(
      html`
        ${rosterError ? html`<div role="alert">${rosterError} <button class="btn" @click=${() => void refresh()}>Retry roster</button></div>` : nothing}
        ${pageError ? html`<div role="alert">${pageError} <button class="btn" @click=${() => location.reload()}>Reload</button></div>` : nothing}
        ${sidebar()} ${loading ? html`<div role="status" class="empty compact">Loading…</div>` : nothing}
      `,
      list,
    );
  }

  render(
    html`<span class="user-name">${user}</span>
      <button
        type="button"
        class="icon-btn"
        aria-label="Sign out"
        ${tip("Sign out")}
        @click=${() => void sx.logout().catch(failure)}
      >
        ${icon(LogOut, 16)}
      </button>`,
    footer,
  );
  window.addEventListener("sx-attention-resolved", (event) => {
    const { detail } = event as CustomEvent<{ projectId: string; agentId: string }>;
    if (detail?.projectId !== projectId || detail.agentId !== selected?.id) return;
    if (view === "Requests") void loadPage("Requests");
    void refresh();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  window.addEventListener("popstate", () => void refresh(new URLSearchParams(location.search), true));
  await refresh(new URLSearchParams(location.search), true);
  setInterval(() => {
    if (document.hidden || !selected) return;
    void refresh();
    if (view !== "Bots") void loadPage(view, false, true);
  }, 30_000);
}
