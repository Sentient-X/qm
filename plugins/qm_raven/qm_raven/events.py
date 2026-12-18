import json
import mimetypes
import time
from datetime import timezone
from zoneinfo import ZoneInfo

import frappe
import requests
from frappe.utils import get_datetime, get_system_timezone
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from qm_raven.protocol import encode, number, signature


def participants(channel, service):
    members = set(
        frappe.get_all("Raven Channel Member", filters={"channel_id": channel.name}, pluck="user_id")
    )
    if service not in members or channel.is_archived:
        return {}
    if channel.is_direct_message:
        if len(members) != 2 or members != {channel.dm_user_1, channel.dm_user_2}:
            return {}
    elif channel.type in ("Open", "Public"):
        members.update(
            frappe.get_all("Raven Workspace Member", filters={"workspace": channel.workspace}, pluck="user")
        )
    users = {key: {"id": encode(key)} for key in members}
    users[service]["bot"] = True
    for user in frappe.get_all(
        "User",
        filters={"name": ["in", list(members)], "enabled": 1},
        fields=["name", "email", "full_name", "user_type"],
    ):
        if (
            user.name != service
            and user.name not in ("Guest", "Administrator")
            and user.user_type == "System User"
        ):
            users[user.name].update(email=user.email, name=user.full_name)
    return users


def parent(channel_id):
    channel = frappe.get_doc("Raven Channel", channel_id)
    if not channel.is_thread:
        return channel, None
    root = frappe.db.get_value("Raven Message", channel.name, "channel_id")
    return frappe.get_doc("Raven Channel", root), number(channel.name)


def message(doc, method):
    config = frappe.conf.get("qm_raven")
    if not config or doc.owner == config["user"] or doc.is_bot_message or doc.message_type == "System":
        return
    if method == "on_trash":
        kind = "message.deleted"
    elif not (old := doc.get_doc_before_save()):
        if doc.message_type in ("File", "Image") and not doc.file:
            return
        kind = "message.created"
    elif old.file != doc.file and doc.file and not old.file:
        kind = "message.created"
    elif old.text != doc.text or old.file != doc.file:
        kind = "message.updated"
    else:
        return
    action = None
    if (
        kind == "message.created"
        and doc.is_reply
        and doc.linked_message
        and (doc.content or "").startswith("qm ")
    ):
        card = frappe.get_doc("Raven Message", doc.linked_message)
        if card.channel_id == doc.channel_id and card.owner == config["user"]:
            actions = (frappe.parse_json(card.json) or {}).get("qm_actions", [])
            for index, option in enumerate(actions, 1):
                if doc.content == f"qm {index}" and (
                    not option.get("user_ids") or encode(doc.owner) in option["user_ids"]
                ):
                    action = {"id": option["id"]}
                    return queue(card, "action.invoked", doc.owner, doc.name, action)
            if actions:
                return
    queue(doc, kind, doc.owner, f"{doc.name}:{doc.modified}")


def reaction(doc, method):
    if frappe.conf.get("qm_raven") and doc.owner != frappe.conf.qm_raven["user"]:
        queue(
            frappe.get_doc("Raven Message", doc.message),
            "reaction.added",
            doc.owner,
            doc.name,
            {"name": doc.reaction},
        )


def reaction_removed(message_id):
    if (
        frappe.conf.get("qm_raven")
        and frappe.session.user != frappe.conf.qm_raven["user"]
        and frappe.form_dict.get("reaction")
    ):
        queue(
            frappe.get_doc("Raven Message", message_id),
            "reaction.removed",
            frappe.session.user,
            frappe.generate_hash(),
            {"name": frappe.form_dict.reaction},
        )


def queue(doc, kind, actor, key, detail=None):
    config = frappe.conf.qm_raven
    channel, thread = parent(doc.channel_id)
    service = config["user"]
    if (
        channel.is_thread
        or channel.is_archived
        or not frappe.db.exists("Raven Channel Member", {"user_id": service, "channel_id": channel.name})
    ):
        return
    created = get_datetime(doc.creation).replace(tzinfo=ZoneInfo(get_system_timezone()))
    payload = {
        "id": number(doc.name),
        "body": doc.content or "",
        "created_at": created.astimezone(timezone.utc).isoformat(),
        "mentions_agent": any(m.user == service for m in doc.mentions),
        "app_post": doc.owner == service,
    }
    if doc.file and kind == "message.created":
        file = frappe.db.get_value(
            "File",
            {"attached_to_doctype": "Raven Message", "attached_to_name": doc.name, "file_url": doc.file},
            ["file_name", "file_size"],
            as_dict=True,
        )
        if file:
            payload["files"] = [
                {
                    "id": payload["id"],
                    "name": file.file_name,
                    "size_bytes": file.file_size or 0,
                    "content_type": mimetypes.guess_type(file.file_name)[0] or "application/octet-stream",
                }
            ]
    event = {
        "protocol": 2,
        "type": kind,
        "account": config["tenant"],
        "event_id": f"{kind}:{key}",
        "message": payload,
        "thread_id": thread,
    }
    frappe.enqueue(
        "qm_raven.events.deliver",
        enqueue_after_commit=True,
        channel_id=channel.name,
        actor=actor,
        author=doc.owner,
        envelope=event,
        detail=detail,
    )


def deliver(channel_id, actor, author, envelope, detail):
    event = envelope
    config = frappe.conf.get("qm_raven")
    if not config or event["account"] != config["tenant"]:
        return
    channel = frappe.get_doc("Raven Channel", channel_id)
    people = participants(channel, config["user"])
    if actor not in people or "email" not in people[actor] or author not in people:
        return
    event["chat"] = {
        "id": encode(channel_id),
        "kind": "dm" if channel.is_direct_message else "group",
        "name": channel.channel_name,
        "members": list(people.values()),
    }
    event["message"]["user"] = people[author]
    if detail:
        event[event["type"].partition(".")[0]] = {**detail, "user": people[actor]}
    body = json.dumps(event, separators=(",", ":"))
    at = str(int(time.time()))
    session = requests.Session()
    session.mount(
        "https://",
        HTTPAdapter(
            max_retries=Retry(
                total=3, backoff_factor=1, status_forcelist=(429, 502, 503, 504), allowed_methods={"POST"}
            )
        ),
    )
    response = session.post(
        config["url"] + "/v1/surfaces/raven/events",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-Agent-App-Account": config["tenant"],
            "X-Agent-App-Request-Timestamp": at,
            "X-Agent-App-Signature": signature(config["secret"], at, body),
        },
        timeout=30,
        allow_redirects=False,
    )
    response.raise_for_status()
    if response.status_code != 200 or not response.json().get("ok"):
        raise RuntimeError(f"QM refused Raven delivery {event['event_id']}")
