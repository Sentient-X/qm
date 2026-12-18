import hashlib

import frappe
from raven.api.raven_channel import create_direct_message_channel

from raven.api.raven_channel_member import add_channel_members
from raven.api.workspaces import can_create_channel

from qm_raven.events import participants
from qm_raven.history import membership, named_channel
from qm_raven.protocol import encode


def resolve(channel, data, service):
    viewer, people = membership(channel, data, service)
    if data.get("channel"):
        target = named_channel(data["channel"])
        audience = participants(target, service)
        if viewer not in audience:
            raise frappe.PermissionError
        return {
            "chat": encode(target.name),
            "members": [user.get("email", "") for key, user in audience.items() if key != service],
        }
    if "participants" in data:
        return group(channel, viewer, data, service)
    user = lookup(data["recipient"].strip(), service)
    if user.name not in people and not workspaces({viewer, service, user.name}):
        raise frappe.PermissionError
    if not data.get("confirmed"):
        return {"members": [user.email]}
    if [user.email] != data["confirmed"]:
        raise frappe.PermissionError
    return {"chat": encode(create_direct_message_channel(user.name)), "members": [user.email]}


def lookup(recipient, service):
    users = frappe.get_all(
        "User",
        filters={
            "enabled": 1,
            "user_type": "System User",
            "email" if "@" in recipient else "full_name": recipient,
        },
        fields=["name", "email"],
        limit=2,
    )
    if len(users) != 1 or users[0].name in (service, "Guest", "Administrator"):
        raise frappe.PermissionError
    user = users[0]
    if not frappe.db.exists("Raven User", {"name": user.name, "type": "User", "enabled": 1}):
        raise frappe.PermissionError
    return user


def workspaces(users):
    return set.intersection(
        *(
            set(frappe.get_all("Raven Workspace Member", filters={"user": u}, pluck="workspace"))
            for u in users
        )
    )


def group_label(users):
    return "qm-group-" + hashlib.sha256("\0".join(sorted(users)).encode()).hexdigest()[:20]


def verify_group(channel, service):
    if channel.owner == service and channel.channel_name.startswith("qm-group-"):
        if channel.type != "Private" or channel.channel_name != group_label(participants(channel, service)):
            raise frappe.PermissionError


def group(channel, viewer, data, service):
    if not 1 <= len(data["participants"]) <= 8:
        raise frappe.PermissionError
    users = {viewer: data["viewer"]}
    for recipient in data["participants"]:
        user = lookup(recipient.strip(), service)
        users[user.name] = user.email
    if not 2 <= len(users) <= 8:
        raise frappe.PermissionError
    emails = sorted(users.values())
    members = set(users) | {service}
    shared = workspaces(members)
    if channel.workspace in shared:
        workspace = channel.workspace
    elif len(shared) == 1:
        workspace = next(iter(shared))
    else:
        raise frappe.PermissionError
    if not data.get("confirmed"):
        return {"members": emails}
    if emails != data["confirmed"]:
        raise frappe.PermissionError
    label = group_label(members)
    existing = frappe.db.get_value("Raven Channel", {"workspace": workspace, "channel_name": label}, "name")
    if existing:
        target = frappe.get_doc("Raven Channel", existing)
    elif (
        data.get("create")
        and can_create_channel(workspace)
        and not frappe.db.get_value("Raven Workspace", workspace, "only_admins_can_create_channels")
    ):
        target = frappe.get_doc(
            {"doctype": "Raven Channel", "workspace": workspace, "channel_name": label, "type": "Private"}
        ).insert()
        add_channel_members(target.name, sorted(users))
    else:
        raise frappe.PermissionError
    target.check_permission("read")
    if target.owner != service or target.type != "Private" or set(participants(target, service)) != members:
        raise frappe.PermissionError
    return {"chat": encode(target.name), "members": emails}
