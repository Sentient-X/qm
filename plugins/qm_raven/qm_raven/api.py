import base64
import hashlib
import json
import os

import frappe
from frappe.utils.file_manager import save_file
from raven.api.raven_channel import create_direct_message_channel, toggle_pin_message
from raven.api.reactions import react
from raven.api.threads import create_thread
from raven.utils import is_channel_member

from qm_raven.approvals import card
from qm_raven.render import render
from qm_raven.auth import RAVEN_PATH
from qm_raven.events import parent
from qm_raven.history import attachment, history
from qm_raven.directory import resolve, verify_group
from qm_raven.protocol import decode, name, number, verify


def require(condition):
    if not condition:
        raise frappe.PermissionError


def channel_for(channel_id):
    channel = frappe.get_doc("Raven Channel", channel_id)
    channel.check_permission("read")
    require(not channel.is_archived and is_channel_member(channel_id))
    return channel


def post(channel, data, config):
    if recipient := data.get("recipient_user_id"):
        user = decode(recipient)
        require(is_channel_member(channel.name, user))
        channel = channel_for(create_direct_message_channel(user))
    elif thread := data.get("thread_id"):
        root = frappe.get_doc("Raven Message", name(thread), for_update=True)
        require(root.channel_id == channel.name)
        if not root.is_thread:
            create_thread(root.name)
        channel = channel_for(root.name)
        require(channel.is_thread)
    first = None
    for index, file in enumerate(data.get("files") or [None]):
        key = data.get("client_message_id")
        doc_id = None
        if key:
            doc_id = hashlib.sha256(
                json.dumps([config["tenant"], channel.name, key, index]).encode()
            ).hexdigest()[:32]
        if doc_id and frappe.db.exists("Raven Message", doc_id):
            doc = frappe.get_doc("Raven Message", doc_id)
            require(doc.owner == config["user"] and doc.channel_id == channel.name)
        else:
            body, metadata = (
                card(doc_id, channel.name, data)
                if data.get("actions") and not index
                else (render(data.get("body", ""), channel.name) if not index else "", None)
            )
            doc = frappe.get_doc(
                {
                    "doctype": "Raven Message",
                    "channel_id": channel.name,
                    "message_type": "File" if file else "Text",
                    "text": body,
                    "hide_link_preview": int(bool(metadata)),
                    "json": metadata,
                }
            )
            doc.insert(set_name=doc_id)
            if file:
                saved = save_file(
                    os.path.basename(file["name"]),
                    base64.b64decode(file["content"], validate=True),
                    "Raven Message",
                    doc.name,
                    is_private=1,
                    df="file",
                )
                doc.file = saved.file_url
                doc.save()
        first = first or doc.name
    return {"message_id": number(first)}


@frappe.whitelist(methods=["POST"])
def dispatch():
    config = frappe.conf.get("qm_raven")
    require(
        config
        and frappe.session.user == config["user"]
        and frappe.session.user not in ("Guest", "Administrator")
    )
    request = frappe.request
    raw = request.get_data(as_text=True)
    require(verify(config, request.headers, raw, RAVEN_PATH))
    command = json.loads(raw)
    op, data = command["operation"], command["data"]
    if op == "download":
        doc = frappe.get_doc("Raven Message", name(data["message_id"]))
        doc.check_permission("read")
        root, _ = parent(doc.channel_id)
        channel_for(root.name)
        file = frappe.get_doc(
            "File",
            {"attached_to_doctype": "Raven Message", "attached_to_name": doc.name, "file_url": doc.file},
        )
        file.check_permission("read")
        require(not file.is_remote_file)
        content = file.get_content(encodings=[])
        return {
            "content": base64.b64encode(content.encode() if isinstance(content, str) else content).decode()
        }
    channel = channel_for(decode(data["chat_id"]))
    require(not channel.is_thread)
    if op == "resolve":
        return resolve(channel, data, config["user"])
    if op == "attachment":
        return attachment(channel, data, config["user"])
    if op == "history":
        return history(channel, data, config["user"])
    verify_group(channel, config["user"])
    if op == "post":
        return post(channel, data, config)
    if op == "typing":
        target = channel.name
        if data.get("thread_id"):
            thread = name(data["thread_id"])
            if frappe.db.exists("Raven Channel", thread):
                require(parent(thread)[0].name == channel.name)
                target = thread
        frappe.publish_realtime(
            "qm_raven_activity",
            {"channel": target, "id": data["activity"], "active": bool(data["typing"])},
            doctype="Raven Channel",
            docname=target,
        )
        return {"ok": True}
    doc = frappe.get_doc("Raven Message", name(data["message_id"]), for_update=True)
    doc.check_permission("read")
    require(parent(doc.channel_id)[0].name == channel.name)
    target = channel_for(doc.channel_id)
    if op == "react":
        exists = frappe.db.exists(
            "Raven Message Reaction",
            {"message": doc.name, "owner": config["user"], "reaction": data["emoji"]},
        )
        if bool(exists) != data["on"]:
            react(doc.name, data["emoji"])
    elif op == "pin":
        if not any(p.message_id == doc.name for p in target.pinned_messages):
            toggle_pin_message(target.name, doc.name)
    elif op == "update":
        require(doc.owner == config["user"])
        doc.text, doc.json = (
            card(doc.name, doc.channel_id, data)
            if data.get("actions")
            else (render(data["body"], doc.channel_id), None)
        )
        doc.flags.editing_metadata = True
        doc.save()
    elif op == "delete":
        require(doc.owner == config["user"])
        doc.delete()
    else:
        raise frappe.ValidationError("Unknown Raven operation")
    return {"ok": True}
