import hashlib
import html
import json
import time
from urllib.parse import urlencode

import frappe
from frappe.utils.password import decrypt, encrypt

from qm_raven.events import parent, participants, queue
from qm_raven.protocol import encode


def card(message_id, channel, data):
    config = frappe.conf.qm_raven
    actions = data["actions"]
    if not message_id or not data.get("review") or not all(a.get("user_ids") for a in actions):
        raise frappe.ValidationError("Approval requires a requester, review and delivery ID")
    sealed = encrypt(
        json.dumps(
            {
                "tenant": config["tenant"],
                "channel": channel,
                "id": message_id,
                "actions": actions,
                "summary": data["body"],
                **data["review"],
            }
        )
    )
    url = frappe.utils.get_url("/qm-review?" + urlencode({"message_id": message_id}))
    title = html.escape(data["body"]).replace("\n", "<br>")
    return f'<p>{title}</p><p><a href="{html.escape(url)}">Review request</a></p>', {"qm_review": sealed}


def load(message_id, lock=False):
    config = frappe.conf.get("qm_raven")
    if not config or not isinstance(message_id, str):
        raise frappe.PermissionError
    doc = frappe.get_doc("Raven Message", message_id, for_update=lock)
    doc.check_permission("read")
    if doc.owner != config["user"]:
        raise frappe.PermissionError
    root, _ = parent(doc.channel_id)
    viewer = participants(root, config["user"]).get(frappe.session.user)
    if not viewer or not viewer.get("email"):
        raise frappe.PermissionError
    sealed = (frappe.parse_json(doc.json) or {}).get("qm_review")
    if not sealed:
        return doc, None
    data = json.loads(decrypt(sealed))
    if (data["tenant"], data["channel"], data["id"]) != (config["tenant"], doc.channel_id, doc.name):
        raise frappe.PermissionError
    data["actions"] = [a for a in data["actions"] if encode(frappe.session.user) in a["user_ids"]]
    if not data["actions"]:
        return doc, None
    if data["expiresAt"] <= time.time() * 1000:
        return doc, None
    return doc, data


def job_key(message_id):
    return "qm-review-" + message_id


def pending(job):
    return bool(
        frappe.db.exists(
            "Integration Request",
            {"name": job, "integration_request_service": "QM Raven", "status": "Queued"},
        )
    )


def choice(action):
    return hashlib.sha256(action["id"].encode()).hexdigest()


@frappe.whitelist(methods=["GET"])
def review(message_id: str):
    doc, data = load(message_id)
    if not data:
        return {"active": False}
    return {
        "active": True,
        "summary": data["summary"],
        "details": data["details"],
        "pending": pending(job_key(doc.name)),
        "actions": [{"key": choice(a), "label": a["label"], "style": a["style"]} for a in data["actions"]],
    }


@frappe.whitelist(methods=["POST"])
def decide(message_id: str, key: str):
    doc, data = load(message_id, lock=True)
    action = next((a for a in data["actions"] if choice(a) == key), None) if data else None
    if not action:
        raise frappe.PermissionError
    job = job_key(doc.name)
    if pending(job):
        raise frappe.ValidationError("Decision already in progress")
    queue(doc, "action.invoked", frappe.session.user, f"{doc.name}:{key}", {"id": action["id"]}, job_id=job)
    return {"queued": True}
