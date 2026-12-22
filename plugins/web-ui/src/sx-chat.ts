import { html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { ArrowDown, ArrowUp, Check, Copy, RefreshCw, Square, SquarePen, Wrench } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { assistantMessage } from "./assistant-sidebar";
import { composerInput, imeComposing, resizeComposerInput } from "./composer-input";
import { icon } from "./icons";
import { installMarkdownSanitizer } from "./markdown-sanitize";
import { markdown } from "./message-markdown";
import { formatMessageTime } from "./message-time";
import { decorateTextCodeBlocks } from "./text-code";
import { createTranscriptViewport, preserveTranscriptScroll } from "./transcript-viewport";
import { copyText } from "./ui";
import { sx, type SxAgent, type SxMessage, type SxSession, type SxPart } from "./sx-api";
import { mountSxAttention } from "./sx-attention";
import "./sx-chat.css";

type Page = Awaited<ReturnType<typeof sx.messages>>;
type Receipt = Awaited<ReturnType<typeof sx.input>> & { inputId: string };
type Draft = { text: string; sending: boolean; retry?: { text: string; key: string }; error?: string };

function pending(receipt?: Receipt) {
  return receipt !== undefined && !["Failed", "Withdrawn", "Responded"].includes(receipt.status);
}

function messagePart(part: SxPart) {
  if (part.kind === "text") return markdown(part.text);
  if (part.kind === "activity") {
    if (part.text.length < 180) return html`<p class="sx-activity">${part.text}</p>`;
    return html`<details class="sx-tool">
      <summary>${part.text.slice(0, 94)}…</summary>
      <pre>${part.text}</pre>
    </details>`;
  }
  const failed = part.kind === "result" && part.failed;
  const result = failed ? "Tool failed" : "Tool result";
  const label = part.kind === "tool" ? part.name : result;
  return html`<details class="sx-tool" ?data-failed=${failed}>
    <summary>${icon(Wrench, 12)} ${label}</summary>
    <pre>${part.kind === "tool" ? part.args : part.text}</pre>
  </details>`;
}

function messageRow(message: SxMessage, index: number) {
  const text = message.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join("\n");
  const meta = html`<div class="message-meta">
    <time class="message-time" datetime=${message.time}>${formatMessageTime(Date.parse(message.time))}</time>
    ${
      text
        ? html`<button
            type="button"
            class="msg-copy"
            aria-label="Copy message"
            @click=${(e: Event) => void copyText(text, e.currentTarget as HTMLButtonElement)}
          >
            ${icon(Copy, 13)}${icon(Check, 13)}
          </button>`
        : nothing
    }
  </div>`;
  return assistantMessage({
    role: ({ assistant: "agent", user: "human", system: "system" } as const)[message.role],
    index,
    meta,
    text,
    content: html`${message.parts.map(messagePart)}`,
    after:
      message.role === "assistant" ? nothing : html`${message.parts.filter((p) => p.kind !== "text").map(messagePart)}`,
  });
}

function combine(earlier: SxMessage[], later: SxMessage[]) {
  const ids = new Set(later.map((m) => m.id));
  return [...earlier.filter((m) => !ids.has(m.id)), ...later];
}

export function createSxChat(host: HTMLElement, onSent: (sessionId?: string) => void) {
  installMarkdownSanitizer();
  const drafts = new Map<string, Draft>();
  const receipts = new Map<string, Receipt>();
  let release = () => {};
  let redraw = () => {};

  function open(projectId: string, agent: SxAgent, sessionId?: string, session?: SxSession) {
    release();
    const address = (id?: string) => [projectId, agent.id, id].join("/");
    const key = address(sessionId);
    const draft: Draft = drafts.get(key) ?? { text: "", sending: false };
    drafts.set(key, draft);
    const viewport = createTranscriptViewport();
    const root = document.createElement("div");
    root.className = "custom-chat sx-chat";
    host.replaceChildren(root);
    let closed = false;
    let page: Page | undefined;
    let waiting: Awaited<ReturnType<typeof sx.waiting>> = [];
    let queueError = "";
    let messages: SxMessage[] = [];
    let older = false;
    let error = "";
    let cancelling = false;
    let timer: number | undefined;
    let watch: AbortController | undefined;
    const editor = () => root.querySelector<HTMLTextAreaElement>(".composer-input");
    const writable = () => !sessionId || (page?.canSend && !page.archived && !session?.archived);
    const canSend = () => writable() && !draft.sending && !!draft.text.trim();

    function draw(follow = false) {
      if (closed) return;
      const receipt = receipts.get(key);
      const busy = page?.active;
      const last = waiting.some((i) => i.inputId === receipt?.inputId) ? undefined : receipt;
      const status = [last?.status, last?.reason, busy?.status].filter(Boolean).join(" · ");
      const title = page?.title || session?.title || (sessionId ? "Conversation" : "New conversation");
      const readOnly = page?.archived || session?.archived ? "Archived conversation" : "Read-only conversation";
      const current = page ?? session;
      const placeholder = page ? "No messages yet" : "Loading conversation…";
      const empty = current?.ask
        ? html`<div class="sx-work">
            <strong>${current.work ? "Assigned work · " + current.work : "Request"}</strong>
            <p>${current.ask}</p>
            ${current.due ? html`<div>Due ${new Date(current.due).toLocaleString()}</div>` : nothing}
            ${current.blocked || current.answer || (page ? "No conversation recorded yet." : "Loading conversation…")}
          </div>`
        : placeholder;
      viewport.beforeRender();
      render(
        html`<div class="custom-chat-shell">
          <header class="chat-topbar session-topbar">
            <div class="chat-heading">
              <div class="chat-title">${agent.name}</div>
              <div class="chat-subtitle" title=${title}>${title}</div>
            </div>
            <div class="topbar-actions">
              ${
                sessionId
                  ? html`<button
                      type="button"
                      class="icon-btn"
                      title="Refresh conversation"
                      aria-label="Refresh conversation"
                      @click=${() => void refresh()}
                    >
                      ${icon(RefreshCw, 15)}
                    </button>`
                  : nothing
              }
              <button
                type="button"
                class="icon-btn"
                title="New conversation"
                aria-label="New conversation"
                @click=${() => onSent()}
              >
                ${icon(SquarePen, 16)}
              </button>
            </div>
          </header>
          <section class="chat-scroll" tabindex="0" aria-label="Conversation">
            <div class="message-stack">
              ${
                page?.next
                  ? html`<div class="earlier-messages">
                      <button class="earlier-messages-btn" ?disabled=${older} @click=${earlier}>
                        ${older ? "Loading earlier messages…" : "Show earlier messages"}
                      </button>
                    </div>`
                  : nothing
              }
              ${repeat(messages, (m) => m.id, messageRow)}
              ${!messages.length && !error ? html`<div class="empty compact">${!sessionId ? agent.subject || agent.role : empty}</div>` : nothing}
            </div>
          </section>
          <div class="chat-bottom-dock">
            <div class="sx-attention"></div>
            <div class="sx-feedback" role="status">
              ${waiting.map((item) => html`<div class="composer-note">${[item.status, item.summary, item.reason].filter(Boolean).join(" · ")}</div>`)}
              ${queueError ? html`<div class="composer-error">${queueError}</div>` : nothing}
              ${status ? html`<div class="composer-note">${status}</div>` : nothing}
              ${error ? html`<div class="composer-error">${error}</div>` : nothing}
              ${draft.error ? html`<div class="composer-error">${draft.error}</div>` : nothing}
            </div>
            ${
              page && !writable()
                ? html`<div class="empty compact">${readOnly}</div>`
                : html`<form class="composer-wrap" @submit=${submit}>
                    ${composerInput({
                      label: `Message ${agent.name}`,
                      placeholder: `Message ${agent.name}`,
                      disabled: !writable() || draft.sending,
                      value: draft.text,
                      onInput: (event) => {
                        const input = event.currentTarget as HTMLTextAreaElement;
                        draft.text = input.value;
                        resizeComposerInput(input);
                        root.querySelector<HTMLButtonElement>(".send-btn")!.disabled = !canSend();
                      },
                      onKeydown: (event) => {
                        if (!imeComposing(event) && event.key === "Enter" && !event.shiftKey && !event.defaultPrevented)
                          submit(event);
                      },
                    })}
                    <div class="composer-toolbar">
                      <div class="composer-right">
                        ${
                          busy?.turnId && page?.canManage
                            ? html`<button
                                type="button"
                                class="stop-btn"
                                title="Stop this turn"
                                aria-label="Stop this turn"
                                ?disabled=${cancelling}
                                @click=${() => void stop(busy.turnId)}
                              >
                                ${icon(Square, 14)}
                              </button>`
                            : nothing
                        }
                        <button type="submit" class="send-btn" aria-label="Send message" ?disabled=${!canSend()}>
                          ${icon(ArrowUp, 16)}
                        </button>
                      </div>
                    </div>
                  </form>`
            }
            <button
              class="scroll-bottom-btn"
              type="button"
              aria-label="Scroll to bottom"
              @click=${() => viewport.follow(true)}
            >
              ${icon(ArrowDown, 16)}
            </button>
          </div>
        </div>`,
        root,
      );
      viewport.afterRender();
      viewport.sync(root.querySelector<HTMLElement>(".chat-scroll"));
      viewport.follow(follow);
      requestAnimationFrame(() => {
        if (!closed) decorateTextCodeBlocks(root);
      });
    }

    async function earlier() {
      if (!sessionId || !page?.next || older) return;
      older = true;
      draw();
      const before = page.next;
      try {
        const previous = await sx.messages(projectId, sessionId, before);
        if (closed || page.next !== before || previous.agentId !== agent.id) return;
        viewport.cancelFollow();
        const restore = preserveTranscriptScroll(root);
        messages = combine(previous.messages, messages);
        page.next = previous.next;
        draw();
        restore();
      } catch (e) {
        error = errMessage(e);
      } finally {
        older = false;
        draw();
      }
    }

    async function refresh() {
      if (closed || !sessionId) return;
      window.clearTimeout(timer);
      watch?.abort();
      watch = new AbortController();
      const { signal } = watch;
      if (document.hidden) return;
      try {
        const latest = await sx.messages(projectId, sessionId);
        if (signal.aborted) return;
        if (latest.agentId !== agent.id) throw new Error("This conversation belongs to a different agent.");
        const first = latest.messages[0];
        const overlap = first ? messages.findIndex((m) => m.id === first.id) : -1;
        if (page && overlap > 0 && latest.next) {
          messages = [...messages.slice(0, overlap), ...latest.messages];
          latest.next = page.next;
        } else messages = latest.messages;
        const initial = !page;
        if (!page || page.cursor !== latest.cursor || page.active?.status !== latest.active?.status)
          void attention.refresh();
        page = latest;
        error = "";
        draw(initial);
        try {
          const inputs = await sx.waiting(projectId, sessionId, signal);
          if (signal.aborted) return;
          waiting = inputs;
          queueError = "";
        } catch {
          if (signal.aborted) return;
          waiting = [];
          queueError = "Waiting messages unavailable.";
        }
        draw();
        const receipt = receipts.get(key);
        if (receipt && pending(receipt)) {
          const update = await sx.input(projectId, sessionId, receipt.inputId);
          if (signal.aborted) return;
          if (receipt === receipts.get(key)) Object.assign(receipt, update);
          draw();
        }
        if (latest.cursor) {
          while (!signal.aborted) {
            const changed = await sx.wait(projectId, sessionId, latest.cursor, signal);
            if (changed || pending(receipt) || waiting.length || queueError) break;
          }
          if (!signal.aborted) timer = window.setTimeout(refresh, 300);
        } else timer = window.setTimeout(refresh, latest.active ? 2000 : 10000);
      } catch (e) {
        if (signal.aborted) return;
        error = errMessage(e);
        draw();
        timer = window.setTimeout(refresh, 10000);
      }
    }

    async function submit(event: Event) {
      event.preventDefault();
      if (!canSend()) return;
      const text = draft.text.trim();
      if (draft.retry?.text !== text) draft.retry = { text, key: crypto.randomUUID() };
      draft.sending = true;
      draft.error = "";
      draw();
      try {
        const delivery = await sx.send(
          projectId,
          sessionId ? { sessionId } : { agentId: agent.id },
          text,
          draft.retry.key,
        );
        receipts.set(address(delivery.sessionId), delivery);
        draft.text = "";
        draft.retry = undefined;
        if (!closed) {
          onSent(delivery.sessionId);
          void refresh();
        }
      } catch (e) {
        draft.error = errMessage(e);
      } finally {
        draft.sending = false;
        redraw();
        if (!closed) {
          const input = editor();
          if (input) {
            resizeComposerInput(input);
            input.focus();
          }
          viewport.follow(true);
        }
      }
    }

    async function stop(turnId: string) {
      if (!sessionId || !page?.canManage || cancelling || turnId !== page.active?.turnId) return;
      if (!window.confirm("Stop this turn? Completed actions will remain.")) return;
      cancelling = true;
      draw();
      try {
        await sx.cancel(projectId, sessionId, turnId);
        void refresh();
      } catch (e) {
        draft.error = errMessage(e);
      } finally {
        cancelling = false;
        draw();
      }
    }

    redraw = draw;
    draw();
    const input = editor();
    if (input && draft.text) resizeComposerInput(input);
    const attention = mountSxAttention(root.querySelector<HTMLElement>(".sx-attention")!, projectId, agent, sessionId);
    const visible = () => void refresh();
    document.addEventListener("visibilitychange", visible);
    release = () => {
      closed = true;
      if (!draft.text && !draft.sending) drafts.delete(key);
      attention.dispose();
      viewport.dispose();
      watch?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
      root.remove();
    };
    void refresh();
  }

  return {
    open,
    close: () => release(),
    destroy: () => {
      release();
      drafts.clear();
      receipts.clear();
    },
  };
}
