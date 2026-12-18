import hashlib
import json
import mimetypes
import time
from datetime import timezone
from zoneinfo import ZoneInfo

import frappe
import requests
from frappe.utils.password import encrypt, decrypt
from frappe.utils.background_jobs import get_queue, MAX_QUEUED_JOBS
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


def created_at(doc):
    created = get_datetime(doc.creation).replace(tzinfo=ZoneInfo(get_system_timezone()))
    return created.astimezone(timezone.utc).isoformat()


def queue(doc, kind, actor, key, detail=None, job_id=None):
    config = frappe.conf.qm_raven
    channel, thread = parent(doc.channel_id)
    service = config["user"]
    if (
        channel.is_thread
        or channel.is_archived
        or not frappe.db.exists("Raven Channel Member", {"user_id": service, "channel_id": channel.name})
    ):
        return
    payload = {
        "id": number(doc.name),
        "body": doc.content or "",
        "created_at": created_at(doc),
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
    delivery_id = job_id or "qm-event-" + hashlib.sha256(event["event_id"].encode()).hexdigest()
    payload = dict(
        id=delivery_id, channel_id=channel.name, actor=actor, author=doc.owner, envelope=event, detail=detail
    )
    frappe.get_doc(
        {
            "doctype": "Integration Request",
            "integration_request_service": "QM Raven",
            "status": "Queued",
            "data": encrypt(json.dumps(payload)),
        }
    ).insert(set_name=delivery_id, ignore_permissions=True, ignore_if_duplicate=True)
    schedule(delivery_id)


def schedule(delivery_id):
    frappe.enqueue(
        "qm_raven.events.deliver",
        enqueue_after_commit=True,
        job_id=delivery_id,
        deduplicate=True,
        delivery_id=delivery_id,
    )


def retry_pending():
    if not frappe.conf.get("qm_raven"):
        return
    available = int(frappe.conf.get("max_queued_jobs") or MAX_QUEUED_JOBS) - get_queue("default").count
    if available <= 0:
        return
    pending = frappe.get_all(
        "Integration Request",
        filters={"integration_request_service": "QM Raven", "status": "Queued"},
        pluck="name",
        order_by="modified asc, name asc",
        limit=available,
    )
    if pending:
        table = frappe.qb.DocType("Integration Request")
        frappe.qb.update(table).set(table.modified, frappe.utils.now_datetime()).where(
            table.name.isin(pending)
        ).run()
        for delivery_id in pending:
            schedule(delivery_id)


def deliver(delivery_id):
    sealed = frappe.db.get_value(
        "Integration Request",
        {"name": delivery_id, "integration_request_service": "QM Raven", "status": "Queued"},
        "data",
        for_update=True,
    )
    if not sealed:
        return
    payload = json.loads(decrypt(sealed))
    if payload.pop("id") != delivery_id:
        raise frappe.PermissionError
    previous = frappe.session.user
    try:
        frappe.set_user(payload["actor"])
        send_event(**payload)
    finally:
        frappe.set_user(previous)
    frappe.db.delete("Integration Request", {"name": delivery_id, "integration_request_service": "QM Raven"})


def send_event(channel_id, actor, author, envelope, detail):
    event = envelope
    config = frappe.conf.get("qm_raven")
    if not config or event["account"] != config["tenant"]:
        return
    if not frappe.db.exists("Raven Channel", channel_id):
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
    if event["type"] == "action.invoked":
        from qm_raven.approvals import load
        from qm_raven.protocol import name

        try:
            _, active = load(name(event["message"]["id"]))
        except (frappe.DoesNotExistError, frappe.PermissionError):
            return
        if not active or not any(a["id"] == detail["id"] for a in active["actions"]):
            return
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
