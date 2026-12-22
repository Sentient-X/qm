from collections import defaultdict
import mimetypes

import frappe
from frappe.query_builder import Order
from frappe.query_builder.functions import Locate, Lower
from raven.utils import is_channel_member

from qm_raven.events import created_at, participants
from qm_raven.protocol import name, number


def membership(channel, data, service):
    people = participants(channel, service)
    viewer = next(
        (
            key
            for key, user in people.items()
            if user.get("email") and user["email"].lower() == data["viewer"].lower()
        ),
        None,
    )
    if not viewer:
        raise frappe.PermissionError
    return viewer, people


def named_channel(label):
    matches = frappe.get_all(
        "Raven Channel",
        filters={
            "channel_name": label,
            "is_thread": 0,
            "is_direct_message": 0,
            "is_archived": 0,
        },
        pluck="name",
        limit=2,
    )
    if len(matches) != 1:
        raise frappe.PermissionError
    channel = frappe.get_doc("Raven Channel", matches[0])
    channel.check_permission("read")
    return channel


def scope(channel, data, service):
    viewer, people = membership(channel, data, service)
    if data.get("channel_name"):
        channel = named_channel(data["channel_name"])
        audience = participants(channel, service)
        if not people.keys() <= audience.keys() or not audience.get(viewer, {}).get("email"):
            raise frappe.PermissionError
        people = audience
    room = channel.name
    root = None
    if data.get("thread_id"):
        root = frappe.get_doc("Raven Message", name(data["thread_id"]))
        if root.channel_id != room:
            raise frappe.PermissionError
        if root.is_thread:
            room = root.name
            thread = frappe.get_doc("Raven Channel", room)
            thread.check_permission("read")
            if thread.is_archived or not thread.is_thread or not is_channel_member(room, viewer):
                raise frappe.PermissionError
        else:
            root = None
    return people, room, root


def attachment(channel, data, service):
    _, room, root = scope(channel, data, service)
    doc = frappe.get_doc("Raven Message", name(data["message_id"]))
    if not doc.file or (doc.channel_id != room and not (root and doc.name == root.name)):
        raise frappe.PermissionError
    doc.check_permission("read")
    file = frappe.get_doc(
        "File", {"attached_to_doctype": "Raven Message", "attached_to_name": doc.name, "file_url": doc.file}
    )
    file.check_permission("read")
    if file.is_remote_file:
        raise frappe.PermissionError
    return {
        "id": number(doc.name),
        "name": file.file_name,
        "size_bytes": file.file_size or 0,
        "content_type": mimetypes.guess_type(file.file_name)[0] or "application/octet-stream",
    }


def workspaces(users):
    members = defaultdict(set)
    for row in frappe.get_all(
        "Raven Workspace Member", filters={"user": ["in", list(users)]}, fields=["workspace", "user"]
    ):
        members[row.workspace].add(row.user)
    return {name for name, group in members.items() if users <= group}


def searchable(people, service):
    ids = frappe.get_all("Raven Channel Member", filters={"user_id": service}, pluck="channel_id")
    channels = frappe.get_all(
        "Raven Channel",
        filters={"name": ["in", ids], "is_archived": 0, "is_direct_message": 0, "is_thread": 0},
        fields=["name", "channel_name", "workspace", "type"],
    )
    rooms = defaultdict(set)
    spaces = workspaces(set(people))
    for row in frappe.get_all(
        "Raven Channel Member",
        filters={"channel_id": ["in", ids], "user_id": ["in", list(people)]},
        fields=["channel_id", "user_id"],
    ):
        rooms[row.channel_id].add(row.user_id)
    return {
        row.name: row.channel_name
        for row in channels
        if (row.workspace in spaces if row.type in ("Public", "Open") else people.keys() <= rooms[row.name])
    }


def history(channel, data, service):
    people, room, root = scope(channel, data, service)
    rooms = {room: None}
    if data.get("search_all"):
        if not data.get("match") or root:
            raise frappe.PermissionError
        rooms.update(searchable(people, service))
    limit = max(1, int(data["count"]))
    m = frappe.qb.DocType("Raven Message")
    query = (
        frappe.qb.from_(m)
        .select(m.name, m.channel_id, m.owner, m.creation, m.content, m.message_reactions, m.file)
        .where(m.channel_id.isin(list(rooms)) & (m.message_type != "System"))
    )
    if needle := data.get("match", "").strip().lower():
        query = query.where(Locate(needle, Lower(m.content)) > 0)
    if data.get("before_id"):
        before = frappe.get_doc("Raven Message", name(data["before_id"]))
        if root and before.name == root.name:
            return {"messages": [], "hasMore": False}
        if before.channel_id not in rooms:
            raise frappe.PermissionError
        query = query.where(
            (m.creation < before.creation) | ((m.creation == before.creation) & (m.name < before.name))
        )
    rows = (
        query.orderby(m.creation, order=Order.desc)
        .orderby(m.name, order=Order.desc)
        .limit(limit + 1)
        .run(as_dict=True)
    )
    if root and (not needle or needle in (root.content or "").lower()):
        rows.append(root)

    def serialize(row):
        reactions = frappe.parse_json(row.message_reactions) or {}
        return {
            "id": number(row.name),
            "created_at": created_at(row),
            **(
                {"parent": {"id": number(root.name), "created_at": created_at(root)}}
                if root and row.name != root.name
                else {}
            ),
            "name": people.get(row.owner, {}).get("name", "someone"),
            "text": (
                f"#{rooms[row.channel_id]} · " if data.get("search_all") and rooms[row.channel_id] else ""
            )
            + (row.content or ""),
            "isSelf": row.owner == service,
            "files": [row.file.split("/")[-1]] if row.file else [],
            "reactions": [{"name": key, "count": value["count"]} for key, value in reactions.items()],
        }

    return {"messages": [serialize(row) for row in reversed(rows[:limit])], "hasMore": len(rows) > limit}
