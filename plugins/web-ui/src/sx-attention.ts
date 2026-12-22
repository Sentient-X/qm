import { html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { errMessage } from "../../chassis/src/errors";
import { sx, type SxAgent, type SxAttention } from "./sx-api";

function question(prompt: SxAttention["prompts"][number], index: number) {
  return html`<fieldset>
    <legend>${prompt.text}</legend>
    ${prompt.detail ? html`<div>${prompt.detail}</div>` : nothing}
    ${prompt.options.map(
      (option) =>
        html`<label>
          <input type=${prompt.multi ? "checkbox" : "radio"} name=${"choice" + index} value=${option.label} />
          <span>${option.label}${option.description ? html` · ${option.description}` : nothing}</span>
        </label>`,
    )}
    <textarea
      name=${"custom" + index}
      rows="2"
      maxlength="8000"
      aria-label=${prompt.text}
      placeholder=${prompt.options.length ? "Or write your answer" : "Your answer"}
    ></textarea>
  </fieldset>`;
}

export function mountSxAttention(host: HTMLElement, projectId: string, agent: SxAgent, sessionId?: string) {
  let request = 0;
  let closed = false;
  let items: SxAttention[] = [];
  let next: string | undefined;
  let issue = "";
  let sending = "";
  const attempts = new Map<string, { payload: string; key: string }>();
  const errors = new Map<string, string>();
  const identity = (item: SxAttention) => JSON.stringify([item.id, item.revision, item.questionId]);

  async function submit(item: SxAttention, event: SubmitEvent) {
    event.preventDefault();
    if (closed || sending || !item.canReply || item.sessionId !== sessionId) return;
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const reply = String(data.get("reply") ?? "").trim();
    const answers = item.prompts.map((prompt, index) => ({
      questionId: prompt.id,
      selected: data.getAll("choice" + index).map(String),
      custom: String(data.get("custom" + index) ?? "").trim(),
    }));
    const id = identity(item);
    if (item.kind === "card" ? !reply : !answers.length || answers.some((a) => !a.selected.length && !a.custom)) {
      errors.set(id, item.kind === "card" ? "Enter a reply." : "Choose or write an answer for each question.");
      draw();
      return;
    }
    const payload = JSON.stringify([answers, reply]);
    const last = attempts.get(id);
    const key = last?.payload === payload ? last.key : crypto.randomUUID();
    attempts.set(id, { payload, key });
    errors.delete(id);
    sending = id;
    draw();
    try {
      if (item.kind === "question") await sx.answer(projectId, item, answers, key);
      else await sx.reply(projectId, item, reply, key);
      request++;
      items = items.filter((row) => identity(row) !== id);
      window.dispatchEvent(
        new CustomEvent("sx-attention-resolved", { detail: { projectId, agentId: agent.id, sessionId } }),
      );
    } catch (e) {
      errors.set(id, errMessage(e));
    } finally {
      sending = "";
      draw();
    }
  }

  function card(item: SxAttention) {
    const id = identity(item);
    const hint = item.kind === "question" ? "Send answers" : "Reply and clear escalation";
    return html`<details class="sx-ask">
      <summary>${item.kind === "question" ? "Question" : "Board card"} · ${item.title}</summary>
      ${item.reason ? html`<p>${item.reason}</p>` : nothing}
      ${item.href?.startsWith("https://") ? html`<a href=${item.href} target="_blank" rel="noopener noreferrer">Open in SX</a>` : nothing}
      ${
        item.canReply
          ? html`<form @submit=${(event: SubmitEvent) => void submit(item, event)}>
              <fieldset ?disabled=${!!sending}>
                ${
                  item.kind === "question"
                    ? item.prompts.map(question)
                    : html`<textarea
                        name="reply"
                        rows="2"
                        aria-label="Card reply"
                        placeholder="Reply to this card"
                        required
                      ></textarea>`
                }
                ${errors.has(id) ? html`<div class="composer-error" role="alert">${errors.get(id)}</div>` : nothing}
                <button type="submit" class="btn compact">${sending === id ? "Sending…" : hint}</button>
              </fieldset>
            </form>`
          : html`<p>${item.unavailable || "You cannot reply to this request."}</p>`
      }
    </details>`;
  }

  function draw() {
    if (closed) return;
    render(
      html`${repeat(items, identity, card)}
      ${
        issue
          ? html`<div class="composer-error" role="alert">
              ${issue} <button type="button" class="btn compact" @click=${() => void refresh()}>Retry</button>
            </div>`
          : nothing
      }
      ${next ? html`<button type="button" class="btn compact" @click=${() => void refresh(next)}>More requests</button>` : nothing}`,
      host,
    );
  }

  async function refresh(before?: string) {
    if (!sessionId || closed) return;
    const own = ++request;
    try {
      const result = await sx.attention(projectId, agent.id, before, sessionId);
      if (closed || own !== request) return;
      const current = result.items.filter((item) => item.sessionId === sessionId);
      items = before ? [...items, ...current] : current;
      next = result.next;
      issue = "";
    } catch (e) {
      if (own !== request) return;
      issue = errMessage(e);
    }
    draw();
  }

  return {
    refresh,
    dispose: () => {
      closed = true;
    },
  };
}
