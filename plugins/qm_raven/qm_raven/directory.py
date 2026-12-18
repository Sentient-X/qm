import hashlib
from collections import defaultdict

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
    (user,) = lookup([data["recipient"]], service)
    if user.name not in people and not workspaces({viewer, service, user.name}):
        raise frappe.PermissionError
    if not data.get("confirmed"):
        return {"members": [user.email]}
    if [user.email] != data["confirmed"]:
        raise frappe.PermissionError
    return {"chat": encode(create_direct_message_channel(user.name)), "members": [user.email]}


def lookup(recipients, service):
    requested = {name.strip().casefold() for name in recipients}
    if not requested or "" in requested:
        raise frappe.PermissionError
    matches = defaultdict(list)
    for row in frappe.get_all(
        "User",
        filters={"enabled": 1, "user_type": "System User"},
        or_filters={"email": ["in", list(requested)], "full_name": ["in", list(requested)]},
        fields=["name", "email", "full_name"],
    ):
        for alias in {row.email.casefold(), (row.full_name or "").casefold()}:
            if alias in requested and ("@" not in alias or alias == row.email.casefold()):
                matches[alias].append(row)
    if any(len(matches[name]) != 1 for name in requested):
        raise frappe.PermissionError
    users = {rows[0].name: rows[0] for rows in matches.values()}
    if users.keys() & {service, "Guest", "Administrator"}:
        raise frappe.PermissionError
    enabled = frappe.get_all(
        "Raven User", filters={"name": ["in", list(users)], "type": "User", "enabled": 1}, pluck="name"
    )
    if set(enabled) != users.keys():
        raise frappe.PermissionError
    return users.values()


def workspaces(users):
    members = defaultdict(set)
    for row in frappe.get_all(
        "Raven Workspace Member", filters={"user": ["in", list(users)]}, fields=["workspace", "user"]
    ):
        members[row.workspace].add(row.user)
    return {name for name, group in members.items() if users <= group}


def group_label(users):
    return "qm-group-" + hashlib.sha256("\0".join(sorted(users)).encode()).hexdigest()[:20]


def verify_group(channel, service):
    if channel.owner == service and channel.channel_name.startswith("qm-group-"):
        if channel.type != "Private" or channel.channel_name != group_label(participants(channel, service)):
            raise frappe.PermissionError


def group(channel, viewer, data, service):
    users = {user.name: user.email for user in lookup(data["participants"], service)}
    users[viewer] = data["viewer"]
    if len(users) < 2:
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
