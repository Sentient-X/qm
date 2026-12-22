export type SxAgent = {
  id: string;
  name: string;
  role: string;
  status: string;
  subject: string;
  sessionId?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  waitingOnAgentId?: string;
  reportsToAgentId?: string;
};
export type SxSession = {
  id: string;
  agentId: string;
  title: string;
  updatedAt: string;
  archived: boolean;
  scheduled: boolean;
  answer?: string;
  ask?: string;
  blocked?: string;
  work?: string;
  due?: string;
};
type SxProject = { id: string; name: string };
export type SxPart =
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; callId: string; args: string }
  | { kind: "result"; callId: string; text: string; failed: boolean }
  | { kind: "activity"; text: string };
export type SxMessage = { id: string; role: "assistant" | "user" | "system"; time: string; parts: SxPart[] };
type Prompt = {
  id: string;
  text: string;
  detail: string;
  multi: boolean;
  options: { label: string; description: string }[];
};
export type SxAttention = {
  id: string;
  kind: "card" | "question";
  title: string;
  sessionId?: string;
  createdAt: string;
  reason?: string;
  href?: string;
  canReply: boolean;
  unavailable?: string;
  cardId?: string;
  revision?: string;
  questionId?: string;
  prompts: Prompt[];
};

type Data = Record<string, unknown>;
function obj(x: unknown): Data {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("Unexpected response from SX.");
  return x as Data;
}
const optional = (x: unknown) => (x == null ? {} : obj(x));
function list(x: unknown) {
  if (x == null) return [];
  if (!Array.isArray(x)) throw new Error("Unexpected list from SX.");
  return x.map(obj);
}
function str(x: unknown) {
  if (typeof x !== "string" || !x) throw new Error("SX returned an incomplete record.");
  return x;
}
const text = (x: unknown) => (typeof x === "string" ? x : "");
function label(raw: unknown, prefix: string) {
  const value = text(raw).replace(prefix, "").replaceAll("_", " ").toLowerCase();
  return value && value !== "unspecified" ? value[0].toUpperCase() + value.slice(1) : "Unknown";
}

async function submitOnce(method: string, projectId: string, payload: Data, key: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([method, projectId, payload]));
  const fingerprint =
    "qm.sx.pending." +
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("");
  const requestKey = sessionStorage.getItem(fingerprint) ?? key;
  sessionStorage.setItem(fingerprint, requestKey);
  const result = await rpc(method, projectId, { ...payload, requestKey });
  sessionStorage.removeItem(fingerprint);
  return result;
}

async function rpc(method: string, projectId?: string, data: Data = {}, signal?: AbortSignal) {
  const r = await fetch("/sx/" + method, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(projectId ? { "X-SX-Project-Id": projectId } : {}) },
    body: JSON.stringify(data),
    signal,
  });
  if (r.status === 401) {
    location.replace("/login");
    throw new Error("Sign in to SX again.");
  }
  const result = obj(await r.json());
  if (!r.ok) throw new Error(text(result.message) || "SX could not complete the request.");
  return result;
}

function session(s: Data): SxSession {
  const observation = optional(s.workObservation);
  const delegated = optional(s.delegatedWork);
  const objective = text(delegated.objective) || text(observation.intentExcerpt);
  return {
    id: str(s.sessionId),
    agentId: str(s.agentId),
    title: objective || str(s.title),
    updatedAt: str(s.updatedAt),
    archived: s.phase === "AGENT_SESSION_PHASE_ARCHIVED",
    scheduled: s.start === "AGENT_SESSION_START_SCHEDULE",
    answer: text(s.answer) || undefined,
    ask: text(s.ask) || objective || undefined,
    blocked: text(observation.admissionBlockedReason) || undefined,
    work: delegated.state ? label(delegated.state, "AGENT_DELEGATED_WORK_STATE_") : undefined,
    due: text(delegated.dueAt) || undefined,
  };
}
function agent(a: Data): SxAgent {
  const now = optional(a.now),
    failing = optional(a.failing),
    failure = optional(failing.failure);
  return {
    id: str(a.agentId),
    name: str(a.name),
    role: text(a.templateName).replaceAll("-", " "),
    status: label(now.state, "AGENT_NOW_STATE_"),
    subject: text(now.subject) || [text(failure.reason), text(failure.nextStep)].filter(Boolean).join(" "),
    sessionId: text(now.sessionId) || text(a.workingSessionId) || text(failing.sessionId) || undefined,
    lastRunAt: text(a.lastRunAt) || undefined,
    nextRunAt: text(a.nextRunAt) || undefined,
    waitingOnAgentId: text(now.waitingOnAgentId) || undefined,
    reportsToAgentId: text(a.reportsToAgentId) || undefined,
  };
}
function part(p: Data): SxPart {
  if (p.text) return { kind: "text", text: str(obj(p.text).text) };
  if (p.toolCall) {
    const t = obj(p.toolCall);
    return { kind: "tool", name: str(t.toolName), callId: str(t.callId), args: text(t.canonicalArguments) };
  }
  if (p.toolResult || p.toolFailure) {
    const t = obj(p.toolResult ?? p.toolFailure);
    return {
      kind: "result",
      callId: str(t.callId),
      text: text(t.canonicalResult) || text(optional(t.failure).message),
      failed: !!p.toolFailure,
    };
  }
  return { kind: "activity", text: describe(p) || "Activity recorded in SX" };
}
function describe(p: Data) {
  if (p.activity) {
    const a = obj(p.activity);
    return [text(a.title), text(a.detail), text(a.output)].filter(Boolean).join(" · ");
  }
  if (p.question)
    return list(obj(p.question).questions)
      .map((q) => str(q.prompt))
      .join("\n");
  if (p.approvalRequest) return "Approval requested · " + text(obj(p.approvalRequest).toolName);
  if (p.approvalResponse) return "Approval decision recorded";
  if (p.goal)
    return text(optional(obj(p.goal).goal).objective) || (obj(p.goal).cleared ? "Goal cleared" : "Goal updated");
  if (p.plan) return "Plan updated";
  if (p.artifact) return "Artifact · " + text(obj(p.artifact).name);
  if (p.operation) return text(obj(p.operation).title);
  return "";
}
const roles = new Map<string, SxMessage["role"]>([
  ["CONVERSATION_ROLE_USER", "user"],
  ["CONVERSATION_ROLE_ASSISTANT", "assistant"],
]);
function sxMessage(m: Data, project: string): SxMessage {
  const parts: SxPart[] = [];
  for (const next of list(m.parts).map(part)) {
    const previous = parts.at(-1);
    if (next.kind === "text" && previous?.kind === "text") previous.text += next.text;
    else parts.push(next);
  }
  const board = boards.get(project);
  if (board && m.role === "CONVERSATION_ROLE_ASSISTANT") {
    for (const block of parts) {
      if (block.kind === "text")
        block.text = block.text.replace(
          /\]\(card:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\)/gi,
          "](" + board + "?card=$1)",
        );
    }
  }
  if (m.failure) parts.push({ kind: "activity", text: "Failed · " + text(obj(m.failure).message) });
  return {
    id: str(m.messageId),
    role: roles.get(text(m.role)) ?? "system",
    time: str(m.createdAt),
    parts,
  };
}

function receipt(result: Data) {
  const r = obj(result.receipt);
  return {
    sessionId: str(r.sessionId),
    status: label(r.state, "DELIVERY_STATE_"),
    inputId: str(r.requestKey),
    turnId: text(r.turnId) || undefined,
    reason: text(r.failureReason) || text(r.admissionBlockedReason) || undefined,
  };
}
const boards = new Map<string, string>();
function attention(a: Data, projectId: string): SxAttention {
  const card = optional(a.card),
    question = optional(a.question),
    req = optional(question.request);
  const prompts = list(req.questions).map((q) => ({
    id: str(q.questionId),
    text: str(q.prompt),
    detail: text(q.detail),
    multi: q.multiSelect === true,
    options: list(q.options).map((o) => ({ label: str(o.label), description: text(o.description) })),
  }));
  const board = boards.get(projectId);
  return {
    id: str(a.itemId),
    kind: a.card ? "card" : "question",
    title: text(card.title) || prompts.map((p) => p.text).join(" "),
    createdAt: str(a.createdAt),
    sessionId: text(a.sessionId) || undefined,
    reason: text(card.reason) || undefined,
    href: board && card.cardId ? board + "?card=" + encodeURIComponent(str(card.cardId)) : undefined,
    canReply: a.canReply === true,
    unavailable: text(a.replyUnavailableReason) || undefined,
    cardId: text(card.cardId) || undefined,
    revision: text(card.revision) || undefined,
    questionId: text(req.partId) || undefined,
    prompts,
  };
}
export const sx = {
  async me() {
    const data = await rpc("me");
    boards.clear();
    const projects: SxProject[] = list(data.projects)
      .filter((p) => !p.disabled)
      .map((p) => {
        const id = str(p.id);
        boards.set(
          id,
          "https://app.sentientx.io/p/" +
            encodeURIComponent(str(p.organizationSlug)) +
            "/" +
            encodeURIComponent(str(p.slug)) +
            "/loop/board",
        );
        return { id, name: str(p.displayName) };
      });
    const home = projects.findIndex(
      (p) => boards.get(p.id) === "https://app.sentientx.io/p/sentientx/platform/loop/board",
    );
    if (home > 0) projects.unshift(...projects.splice(home, 1));
    return { user: str(data.user), projects };
  },
  async logout() {
    try {
      await rpc("logout");
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "Sign-out could not be verified.");
    }
    location.replace("/login");
  },
  async agents(project: string) {
    return list((await rpc("ListAgentSummaries", project)).agents).map(agent);
  },
  async sessions(project: string, agentId: string, before?: string) {
    const data = await rpc("ListAgentSessions", project, { agentId, beforeSessionId: before, limit: 25 });
    return { sessions: list(data.sessions).map(session), next: text(data.nextBeforeSessionId) || undefined };
  },
  async session(project: string, sessionId: string) {
    return session(obj((await rpc("GetAgentSession", project, { sessionId })).session));
  },
  async attention(project: string, agentId: string, before?: string, sessionId?: string) {
    const data = await rpc("ListAgentAttention", project, { agentId, sessionId, beforeCursor: before, limit: 100 });
    return {
      items: list(data.items).map((a) => attention(a, project)),
      next: text(data.nextBeforeCursor) || undefined,
    };
  },
  async messages(project: string, sessionId: string, before?: string) {
    const [data, info] = await Promise.all([
      rpc("ListAgentSessionMessages", project, { sessionId, before, limit: 35 }),
      rpc("GetAgentSession", project, { sessionId }),
    ]);
    const page = obj(data.page),
      edge = optional(data.liveEdge),
      turn = data.liveEdge ? edge.activeTurn : page.activeTurn;
    return {
      ...session(obj(info.session)),
      canSend: info.canSend === true,
      canManage: info.canManage === true,
      messages: list(page.messages).map((message) => sxMessage(message, project)),
      next: text(page.nextBefore) || undefined,
      cursor: text(data.liveEdge ? edge.latestCursor : page.latestCursor) || "0",
      active: turn
        ? {
            turnId: str(obj(turn).turnId),
            status: obj(turn).cancelRequested ? "Stopping" : label(obj(turn).state, "ACTIVE_TURN_STATE_"),
          }
        : undefined,
    };
  },
  async wait(project: string, sessionId: string, cursor: string, signal: AbortSignal) {
    const page = obj(
      (
        await rpc(
          "ListAgentSessionEvents",
          project,
          { sessionId, afterCursor: cursor, limit: 1, waitTimeout: "12s" },
          signal,
        )
      ).page,
    );
    return !!page.historyGap || list(optional(page.batch).events).length > 0;
  },
  async send(project: string, target: { agentId: string } | { sessionId: string }, message: string, key: string) {
    return receipt(await submitOnce("QueueAgentInput", project, { ...target, input: { text: message } }, key));
  },
  async waiting(project: string, sessionId: string, signal: AbortSignal) {
    const data = await rpc("ListAgentInputs", project, { sessionId, waitingOnly: true, limit: 100 }, signal);
    return list(data.inputs).map((r) => ({
      ...receipt({ receipt: r }),
      summary: text(optional(r.input).text).slice(0, 180),
    }));
  },
  async input(project: string, sessionId: string, inputId: string) {
    return receipt(await rpc("GetAgentInput", project, { sessionId, requestKey: inputId }));
  },
  async cancel(project: string, sessionId: string, turnId: string) {
    await rpc("CancelAgentTurn", project, { sessionId, turnId, reason: "Stopped in QM" });
  },
  async answer(
    project: string,
    item: SxAttention,
    answers: { questionId: string; selected: string[]; custom: string }[],
    key: string,
  ) {
    await submitOnce(
      "ResolveAgentQuestion",
      project,
      {
        sessionId: str(item.sessionId),
        questionPartId: str(item.questionId),
        expectedRevision: 0,
        answers: { answers },
      },
      key,
    );
  },
  async reply(project: string, item: SxAttention, message: string, key: string) {
    return receipt(
      await submitOnce(
        "QueueAgentInput",
        project,
        {
          sessionId: str(item.sessionId),
          input: { text: message },
          cardReply: { cardId: str(item.cardId), expectedRevision: str(item.revision) },
        },
        key,
      ),
    );
  },
};
