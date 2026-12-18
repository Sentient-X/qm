import type { App } from "../../api/app-types.ts";
import { userFacingFailureClause } from "../../core/failure-copy.ts";
import type { KeychainApprovalView, KeychainApprovals } from "../../credentials/keychain-approval.ts";
import { samePerson } from "../../directory/person.ts";
import { automationDestination } from "../../core/turn-origin.ts";
import {
  APPROVAL_LIFETIME_MS,
  isSystemActor,
  type ActorAssertion,
  type Delivery,
  type Destination,
  type TurnRequest,
} from "../../types.ts";
import { errMessage } from "../../util/errors.ts";
import {
  APPROVAL_ACTION_IDS,
  APPROVAL_DECISION_LABEL,
  APPROVAL_REQUESTER_ONLY,
  AWAITING_APPROVAL,
  KEYCHAIN_ACTION_IDS,
  approvalButtons,
  approvalCardValue,
  parseApprovalCardValue,
  grantCoverageNote,
  approvalDecision,
  approvalDeliveryKey,
  argText,
  keychainButtons,
  keychainCardWording,
  keychainDecision,
  replayableTurn,
  toolCallView,
  type ApprovalDecision,
  type CardButton,
  type PendingApproval,
} from "../approval-cards.ts";
import type { SurfaceAction } from "../contract.ts";
import type { GenericChatClient } from "./client.ts";
import { deleteGenericChatMessage, editGenericChatMessage, postGenericChatMessage } from "./messages.ts";
import { RAVEN, genericChatUserIds, parseGenericChatAccount, parseGenericChatRef } from "./protocol.ts";

type ApprovalSubject = Pick<PendingApproval, "command" | "summary" | "kind" | "call">;

interface Card {
  body: string;
  actions: SurfaceAction[];
}

export interface GenericChatCard extends Card {
  key: string;
  resolved?: true;
  review?: { details: string; expiresAt: number };
}

export interface GenericChatActionClick {
  eventId: string;
  account: string;
  kind: "group" | "dm";
  chat: string;
  thread?: string;
  messageId: string;
  actionId: string;
  userId: string;
  actor: ActorAssertion;
}

function surfaceAction(button: CardButton, userIds: string[] | undefined): SurfaceAction {
  return {
    id: `${button.actionId}:${encodeURIComponent(button.value)}`,
    label: button.label,
    style: button.style ?? "default",
    ...(userIds ? { userIds } : {}),
  };
}

function parseAction(id: string): { actionId: string; value: string } | undefined {
  const colon = id.indexOf(":");
  if (colon < 1) return undefined;
  try {
    return { actionId: id.slice(0, colon), value: decodeURIComponent(id.slice(colon + 1)) };
  } catch {
    return undefined;
  }
}

function inline(text: string): string {
  const line = text
    .replaceAll("`", "'")
    .split("\n")
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
  return `\`${line}\``;
}

function block(text: string): string {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return `${fence}\n${text}\n${fence}`;
}

function toolTitle(p: ApprovalSubject): string | undefined {
  const view = toolCallView(p);
  if (!view) return undefined;
  return view.tool ? `${view.label} · ${inline(view.tool)}` : inline(view.label);
}

function commandDetail(p: ApprovalSubject): string {
  if (p.kind === "input") return "";
  const view = toolCallView(p);
  if (!view) return `**Command:**\n${block(p.command)}`;
  return Object.entries(view.args)
    .map(([key, value]) => {
      const text = argText(value);
      return text.includes("\n") ? `${key}:\n${block(text)}` : `${key}: ${inline(text)}`;
    })
    .join("\n");
}

function commandApprovalCard(p: PendingApproval, userIds: string[] | undefined): Card {
  const title = toolTitle(p);
  let heading = title ? `🔒 **Approval needed:** ${title}` : "🔒 **Approval needed.**";
  if (p.kind === "input") heading = "🔒 **My security screen flagged part of this message. Allow it?**";
  const lines = [
    heading,
    p.summary && !title ? p.summary : "",
    p.purpose ? `**Why:** ${p.purpose}` : "",
    commandDetail(p),
    `**Flagged as:** ${p.reason}`,
    grantCoverageNote(p, inline),
  ];
  return {
    body: lines.filter(Boolean).join("\n\n"),
    actions: approvalButtons(p).map((b) => surfaceAction(b, userIds)),
  };
}

function commandDecisionBody(p: ApprovalSubject, decision: ApprovalDecision, by?: string): string {
  const subject = p.kind === "input" ? "flagged message" : (toolTitle(p) ?? inline(p.command));
  const who = by ? ` by ${by}` : "";
  return `${decision === "deny" ? "" : "✅ "}${APPROVAL_DECISION_LABEL[decision]}${who} · ${subject}`;
}

function keychainCard(surface: string, view: KeychainApprovalView, account: string | undefined): Card {
  const { pending, duration, status } = keychainCardWording(view);
  const summary = `Use your **${view.service}** credential in ${view.conversation}${duration}.`;
  return {
    body: `${pending ? "🔒 **Approval needed.**" : `**${status}**`}\n\n${summary}`,
    actions: pending
      ? keychainButtons(view.ask).map((b) =>
          surfaceAction(b, account ? genericChatUserIds(surface, view.ask.ownerSurfaceUser, account) : undefined),
        )
      : [],
  };
}

export function genericChatApprovalCardRoute(
  host: Pick<GenericChatClient, "surface" | "cardsInDmsOnly">,
  request: TurnRequest,
): Destination | undefined {
  if (isSystemActor(request.actor.externalId)) return undefined;
  const { surface } = host;
  const dmOnly = host.cardsInDmsOnly === true;
  const dest = automationDestination(request);
  if (dest?.type === surface) {
    if (dmOnly && parseGenericChatRef(surface, dest.target)?.kind !== "dm") return undefined;
    return dest;
  }
  const ref = request.deliveryTarget ? parseGenericChatRef(surface, request.deliveryTarget) : null;
  if (!ref || (dmOnly && ref.kind !== "dm") || !request.liveReplies) return undefined;
  return {
    type: surface,
    target: request.deliveryTarget!,
    account: { id: ref.account, workspace: ref.account },
  };
}

function ravenOwner(ids: string[] | undefined, principal?: string) {
  return ids ?? (principal?.includes("@") ? [Buffer.from(principal).toString("base64url")] : undefined);
}

type RecordView = NonNullable<Awaited<ReturnType<App["getApproval"]>>>;

function ravenApproval(record: RecordView, ids: string[] | undefined, key: string): GenericChatCard {
  const calls: PendingApproval[] = record.batch ?? [{ ...record, reason: record.reason ?? "Approval required" }];
  const value = approvalCardValue(
    record.requestId,
    calls.map((c) => c.requestId),
  );
  const owner = ravenOwner(ids, record.request?.actor.externalId);
  const count = calls.length;
  const purpose =
    record.kind === "input" ? "Review a flagged message" : record.call?.tool || "Review the requested command";
  const details = calls
    .map((c) =>
      [
        c.purpose,
        c.summary,
        c.call ? JSON.stringify(c.call, null, 2) : c.command,
        c.reason,
        grantCoverageNote(c, (text) => text),
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
  const actions = approvalButtons({
    requestId: value,
    grantModes: {
      session: count === 1 && record.grantModes?.session === true,
      always: calls.every(
        (c) =>
          c.grantModes?.always !== false &&
          Boolean(c.grantCovers && c.grantCovers === record.grantCovers && c.grantCaution === record.grantCaution),
      ),
    },
  }).map((b) => surfaceAction(b, owner));
  return {
    key,
    body: count > 1 ? `Approval requested for ${count} calls\n${purpose}` : `Approval requested\n${purpose}`,
    actions,
    review: { details, expiresAt: (record.createdAt ?? Date.now()) + APPROVAL_LIFETIME_MS },
  };
}

export async function genericChatCard(
  surface: string,
  deps: { app: Pick<App, "getApproval">; keychainApprovals?: Pick<KeychainApprovals, "card"> },
  d: Pick<Delivery, "destination" | "idempotencyKey">,
): Promise<GenericChatCard | null | undefined> {
  const { commandApprovalId, keychainAskId } = d.destination;
  const account = parseGenericChatRef(surface, d.destination.target)?.account;
  if (commandApprovalId) {
    const record = await deps.app.getApproval(commandApprovalId);
    if (!record || d.idempotencyKey !== approvalDeliveryKey(commandApprovalId, record)) return null;
    const userIds = account ? genericChatUserIds(surface, record.request?.surfaceOrigin?.author, account) : undefined;
    if (surface === RAVEN) return ravenApproval(record, userIds, d.idempotencyKey);
    return {
      ...commandApprovalCard(
        { ...record, requestId: commandApprovalId, reason: record.reason ?? "Approval required" },
        userIds,
      ),
      key: d.idempotencyKey,
    };
  }
  if (keychainAskId) {
    const view = await deps.keychainApprovals?.card(keychainAskId);
    if (!view) return null;
    const key = `ask:${keychainAskId}:notice`;
    const card = keychainCard(surface, view, account);
    if (surface === RAVEN && card.actions.length) {
      return {
        key,
        body: "Credential access requested",
        review: { details: card.body, expiresAt: view.ask.expiresAt },
        actions: card.actions.map((action) => ({
          ...action,
          ...(action.id.startsWith("keychain_allow_always:") ? { label: "Allow always" } : {}),
          userIds: ravenOwner(action.userIds ? [...action.userIds] : undefined, view.ask.ownerId),
        })),
      };
    }
    return {
      ...card,
      key,
      ...(d.idempotencyKey === key ? {} : { resolved: true as const }),
    };
  }
  return undefined;
}

export function createGenericChatApprovals(deps: {
  client: GenericChatClient;
  app: Pick<App, "turn" | "getApproval" | "ingestSurfaceEvents" | "readSurfaceMessages">;
  keychainApprovals?: Pick<KeychainApprovals, "decide">;
}) {
  const { surface } = deps.client;
  async function invoke(click: GenericChatActionClick): Promise<void> {
    const parsed = parseAction(click.actionId);
    if (!parsed) return;
    const eventId = parseGenericChatAccount(click.account)?.origin
      ? `${click.account}:${click.eventId}`
      : click.eventId;
    const where = {
      surface,
      account: click.account,
      kind: click.kind,
      chat: click.chat,
      ...(click.thread ? { thread: click.thread } : {}),
    };
    const settle = (card: Card): Promise<void> =>
      editGenericChatMessage(deps, where, click.messageId, card.body, card.actions);
    const tell = async (text: string): Promise<void> => {
      await postGenericChatMessage(deps, where, {
        text,
        idempotencyKey: `action:${eventId}`,
        recipientUserId: click.userId,
      });
    };

    const command = APPROVAL_ACTION_IDS.find((id) => id === parsed.actionId);
    if (command) {
      const { cardId, shown } =
        surface === RAVEN ? parseApprovalCardValue(parsed.value) : { cardId: parsed.value, shown: undefined };
      const record = await deps.app.getApproval(cardId);
      const request = record?.request;
      const dest = request ? automationDestination(request) : undefined;
      const target = request?.deliveryTarget ?? (dest?.type === surface ? dest.target : undefined);
      const ref = target ? parseGenericChatRef(surface, target) : null;
      if (!record || !request || ref?.account !== click.account || ref.chat !== click.chat)
        return deleteGenericChatMessage(deps, where, click.messageId);
      if (!samePerson(request.actor.externalId, click.actor.externalId)) return tell(APPROVAL_REQUESTER_ONLY);
      if (surface === RAVEN) {
        if (ref.thread !== click.thread || ref.kind !== click.kind) return;
        const card = ravenApproval(record, [click.userId], approvalDeliveryKey(cardId, record));
        if (!shown || !card.actions.some((a) => a.id === click.actionId)) {
          await editGenericChatMessage(
            deps,
            where,
            click.messageId,
            "This request changed. Review the updated request.",
            card.actions,
            card.review,
          );
          return;
        }
      }
      const decision = approvalDecision(command);
      const { clientSurface: _client, ...replayed } = replayableTurn(request);
      const queued = await deps.app.turn({
        ...replayed,
        surface: request.surface,
        actor: click.actor,
        approval: {
          ...(surface === RAVEN && record.batch?.length
            ? { requestId: record.batch[0]!.requestId, also: record.batch.slice(1).map((c) => c.requestId) }
            : { requestId: cardId }),
          approved: decision !== "deny",
          ...(decision !== "deny" ? { scope: decision } : {}),
        },
        async: true,
        idempotencyKey: `${surface}:action:${eventId}`,
      });
      if (!queued.runId && queued.status === "pending_approval")
        return tell(
          `${queued.reason ?? AWAITING_APPROVAL} This approval stays pending; try again once the conversation is unblocked.`,
        );
      const line =
        surface === RAVEN
          ? `${APPROVAL_DECISION_LABEL[decision]}${click.actor.displayName ? " by " + click.actor.displayName : ""}${record.batch ? " · " + record.batch.length + " calls" : ""}`
          : commandDecisionBody(record, decision, click.actor.displayName);
      return settle({
        body:
          queued.runId || queued.status === "queued"
            ? line
            : `${line}\n\nI can't continue — ${userFacingFailureClause(queued)}.`,
        actions: [],
      });
    }

    const keychain = KEYCHAIN_ACTION_IDS.find((id) => id === parsed.actionId);
    if (!keychain) return;
    if (!deps.keychainApprovals)
      return tell("Couldn't complete this approval: approvals aren't available right now. Try again shortly.");
    let view: KeychainApprovalView;
    try {
      view = await deps.keychainApprovals.decide(parsed.value, click.actor, keychainDecision(keychain));
    } catch (error) {
      return tell(`Couldn't complete this approval: ${errMessage(error)} You can try the button again.`);
    }
    return settle(keychainCard(surface, view, click.account));
  }

  return { invoke };
}
