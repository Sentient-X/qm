import json
import time
from unittest import TestCase
from unittest.mock import patch

import frappe
from raven.api.raven_channel import create_direct_message_channel
from raven.api.raven_message import send_message
from werkzeug.wrappers import Request

from qm_raven import api, approvals, erp, events, protocol
from qm_raven.auth import RAVEN_PATH


class TestBridge(TestCase):
    def setUp(self):
        self.addCleanup(frappe.db.rollback)
        self.addCleanup(frappe.set_user, frappe.session.user)
        frappe.set_user("Administrator")
        self.alice, self.bot, self.bob = [
            f"{prefix}-{frappe.generate_hash(length=8)}@example.org" for prefix in ("alice", "qm", "bob")
        ]
        self.config = {
            "tenant": "1380f160-abd3-4c0d-84b7-94ec7a676204",
            "user": self.bot,
            "secret": "X" * 40,
            "url": "https://qm.example.org",
        }
        self.enterContext(patch.dict(frappe.conf, {"qm_raven": self.config, "qm_erp_doctypes": ["ToDo"]}))
        for email in (self.alice, self.bot, self.bob):
            frappe.get_doc(
                dict(
                    doctype="User",
                    first_name=email.split("-")[0],
                    email=email,
                    send_welcome_email=0,
                    roles=[{"role": "Raven User"}, {"role": "Desk User"}],
                )
            ).insert()
        frappe.set_user(self.alice)

    def test_private_chat(self):
        dm = create_direct_message_channel(self.bot)
        with patch.object(frappe, "enqueue") as enqueue, patch("requests.post") as send:
            send.return_value.status_code = 200
            message = send_message(dm, "hello")
            job = next(
                c.kwargs for c in enqueue.call_args_list if c.args and c.args[0] == "qm_raven.events.deliver"
            )
            self.assertTrue(job.pop("enqueue_after_commit"))
            delivery_id = job["delivery_id"]
            enqueue.reset_mock()
            with patch("qm_raven.events.get_queue") as backlog:
                backlog.return_value.count = 500
                with patch.dict(frappe.conf, {"max_queued_jobs": 500}):
                    events.retry_pending()
                    enqueue.assert_not_called()
            events.retry_pending()
            self.assertIn(delivery_id, [c.kwargs["delivery_id"] for c in enqueue.call_args_list])
            events.deliver(delivery_id)
            events.deliver(delivery_id)
            send.assert_called_once()
            body = json.loads(send.call_args.kwargs["data"])
            self.assertEqual(body["chat"]["kind"], "dm")
            self.assertEqual(body["message"]["user"]["email"], self.alice)
            self.assertEqual(protocol.name(body["message"]["id"]), message.name)
            data = {"chat_id": protocol.encode(dm), "body": "Private reply", "client_message_id": "first"}
            raw = json.dumps({"operation": "post", "data": data})
            at = str(int(time.time()))
            sig = protocol.signature(self.config["secret"], at, f"{self.config['tenant']}:{RAVEN_PATH}:{raw}")
            headers = {
                "X-Agent-App-Account": self.config["tenant"],
                "X-Agent-App-Request-Timestamp": at,
                "X-Agent-App-Signature": sig,
            }
            frappe.local.request = Request.from_values(method="POST", data=raw, headers=headers)
            with self.assertRaises(frappe.PermissionError):
                api.dispatch()
            frappe.set_user(self.bot)
            reply = api.dispatch()
            self.assertEqual(reply, api.dispatch())
            self.assertEqual(
                frappe.db.get_value("Raven Message", protocol.name(reply["message_id"]), "channel_id"), dm
            )
            frappe.local.request = Request.from_values(method="POST", data=raw + " ", headers=headers)
            with self.assertRaises(frappe.PermissionError):
                api.dispatch()

    def test_member_permissions(self):
        todo = frappe.get_doc(
            dict(doctype="ToDo", description="Private task", allocated_to=self.alice)
        ).insert()
        self.assertIn("Private task", erp.get_document("ToDo", todo.name))
        with self.assertRaises(frappe.PermissionError):
            erp.describe_doctype("User")
        with self.assertRaises(frappe.ValidationError):
            erp.list_documents("ToDo", ["*"])
        with patch.object(
            erp.client, "get_list", return_value=[{"name": str(n)} for n in range(2000)]
        ) as read:
            self.assertEqual(
                len(json.loads(erp.list_documents("ToDo", fields=["name"], start=20, limit=2000))), 2000
            )
            read.assert_called_once()
            self.assertEqual(read.call_args.kwargs["limit_page_length"], 2000)
            self.assertEqual(read.call_args.kwargs["limit_start"], 20)
        with patch.object(
            erp.client, "get_list", return_value=[{"name": "x" * erp.QM_RESULT_CHARS}]
        ), self.assertRaises(frappe.ValidationError):
            erp.list_documents("ToDo")
        frappe.set_user(self.bob)
        self.assertEqual(json.loads(erp.list_documents("ToDo", filters={"name": todo.name})), [])
        with self.assertRaises(frappe.PermissionError):
            erp.get_document("ToDo", todo.name)

    def test_private_buttons(self):
        dm = create_direct_message_channel(self.bot)
        frappe.set_user(self.bot)
        data = {
            "body": "Approval requested",
            "client_message_id": "private-card",
            "review": {"details": "confidential invocation", "expiresAt": time.time() * 1000 + 60000},
            "actions": [
                {
                    "id": "hilo_deny:opaque",
                    "label": "Deny",
                    "style": "danger",
                    "user_ids": [protocol.encode(self.alice)],
                }
            ],
        }
        result = api.post(api.channel_for(dm), data, self.config)
        mid = protocol.name(result["message_id"])
        doc = frappe.get_doc("Raven Message", mid)
        from raven.api.chat_stream import get_messages

        other = send_message(dm, "ordinary text")
        frappe.db.set_value("Raven Message", other.name, "json", json.dumps({"label": "qm_review"}))
        with patch("raven.api.chat_stream.track_channel_visit"):
            rows = get_messages(dm)["messages"]
        self.assertTrue(next(row for row in rows if row.name == mid).qm_review)
        self.assertFalse(next(row for row in rows if row.name == other.name).qm_review)
        self.assertTrue(all("json" not in row for row in rows))
        self.assertIn("/qm-review?message_id=", doc.text)
        self.assertNotIn("confidential", doc.text + str(doc.json))
        self.assertNotIn("hilo_deny", str(doc.json))
        frappe.set_user(self.alice)
        view = approvals.review(mid)
        self.assertEqual(view["details"], "confidential invocation")
        key = view["actions"][0]["key"]
        with self.assertRaises(frappe.PermissionError):
            approvals.decide(mid, "hilo_allow_always")
        with patch.object(frappe, "enqueue") as queued, patch("requests.post") as send:
            send.return_value.status_code = 200
            self.assertTrue(approvals.decide(mid, key)["queued"])
            self.assertTrue(approvals.review(mid)["pending"])
            with self.assertRaises(frappe.ValidationError):
                approvals.decide(mid, key)
            kwargs = queued.call_args.kwargs
            for field in ["enqueue_after_commit", "deduplicate", "job_id"]:
                self.assertTrue(kwargs.pop(field))
            frappe.set_user("Administrator")
            send.side_effect = TimeoutError()
            with self.assertRaises(TimeoutError):
                events.deliver(**kwargs)
            self.assertTrue(approvals.pending(kwargs["delivery_id"]))
            send.side_effect = None
            events.deliver(**kwargs)
            self.assertEqual(frappe.session.user, "Administrator")
            self.assertFalse(approvals.pending(kwargs["delivery_id"]))
            action = json.loads(send.call_args.kwargs["data"])
            self.assertEqual(action["action"]["user"]["email"], self.alice)
            self.assertEqual(action["action"]["id"], "hilo_deny:opaque")
            self.assertEqual(action["message"]["id"], result["message_id"])
            send.reset_mock()
            frappe.set_user(self.bob)
            with self.assertRaises(frappe.PermissionError):
                approvals.decide(mid, key)
            frappe.set_user(self.alice)
            frappe.db.set_value("Raven Message", mid, "json", None)
            events.deliver(**kwargs)
            send.assert_not_called()
            with self.assertRaises(frappe.PermissionError):
                approvals.decide(mid, key)
            queued.reset_mock()
            send_message(dm, "qm 1", is_reply=True, linked_message=mid)
            events.deliver(queued.call_args.kwargs["delivery_id"])
            self.assertEqual(json.loads(send.call_args.kwargs["data"])["type"], "message.created")

    def test_mentions(self):
        from qm_raven.render import render

        dm = create_direct_message_channel(self.bot)
        frappe.set_user(self.bot)
        body = render(f"@alice please check `@alice` @{self.bob}", dm)
        msg = send_message(dm, body)
        self.assertEqual([m.user for m in msg.mentions], [self.alice])
        self.assertEqual(body.count("userMention"), 1)

    def test_history(self):
        dm = create_direct_message_channel(self.bot)
        root = send_message(dm, "first")
        second = send_message(dm, "next")
        other = send_message(create_direct_message_channel(self.bob), "unrelated")
        frappe.set_user(self.bot)
        channel = api.channel_for(dm)
        query = {"viewer": self.alice, "count": 1}
        page = api.history(channel, query, self.bot)
        self.assertTrue(page["hasMore"])
        self.assertEqual(page["messages"][0]["id"], protocol.number(second.name))
        prior = api.history(channel, {**query, "before_id": protocol.number(second.name)}, self.bot)
        self.assertFalse(prior["hasMore"])
        self.assertEqual(prior["messages"][0]["text"], "first")
        for invalid in [
            {"viewer": self.bob},
            {"before_id": protocol.number(other.name)},
            {"thread_id": protocol.number(other.name)},
        ]:
            with self.assertRaises(frappe.PermissionError):
                api.history(channel, {**query, **invalid}, self.bot)
        query.update(thread_id=protocol.number(root.name), count=10)
        api.post(channel, {**query, "body": "thread reply", "client_message_id": "thread"}, self.config)
        page = api.history(channel, query, self.bot)
        self.assertEqual([m["text"] for m in page["messages"]], ["first", "thread reply"])
        self.assertTrue(page["messages"][1]["isSelf"])

    def test_directory_and_history_access(self):
        dm = create_direct_message_channel(self.bot)
        frappe.set_user(self.bot)
        channel = api.channel_for(dm)
        recipient = {"viewer": self.alice, "recipient": self.bob}
        with self.assertRaises(frappe.PermissionError):
            api.resolve(channel, recipient, self.bot)
        key = "team-" + frappe.generate_hash(length=8).lower()
        workspace = frappe.get_doc(
            {"doctype": "Raven Workspace", "workspace_name": key, "type": "Private"}
        ).insert(ignore_permissions=True)
        for user in [self.alice, self.bob]:
            frappe.get_doc(
                {"doctype": "Raven Workspace Member", "workspace": workspace.name, "user": user}
            ).insert(ignore_permissions=True)
        self.assertEqual(api.resolve(channel, recipient, self.bot), {"members": [self.bob]})
        with self.assertRaises(frappe.PermissionError):
            api.resolve(channel, {**recipient, "confirmed": [self.alice]}, self.bot)
        created = api.resolve(channel, {**recipient, "confirmed": [self.bob]}, self.bot)
        self.assertEqual(protocol.decode(created["chat"]), create_direct_message_channel(self.bob))
        from qm_raven.directory import lookup
        from qm_raven.history import searchable, workspaces

        with patch.object(frappe.db, "sql", wraps=frappe.db.sql) as sql:

            def reads(recipients):
                sql.reset_mock()
                peers = {person.name for person in lookup(recipients, self.bot)}
                self.assertIn(workspace.name, workspaces(peers | {self.bot}))
                searchable({key: {} for key in peers | {self.bot}}, self.bot)
                return sql.call_count

            self.assertEqual(reads([self.bob]), reads([self.bob, self.alice, self.bob]))
        group = {"viewer": self.alice, "participants": [self.bob]}
        roster = api.resolve(channel, group, self.bot)["members"]
        with self.assertRaises(frappe.PermissionError):
            api.resolve(channel, {**group, "confirmed": roster}, self.bot)
        new = api.resolve(channel, {**group, "confirmed": roster, "create": True}, self.bot)
        self.assertEqual(new, api.resolve(channel, {**group, "confirmed": roster}, self.bot))
        self.assertEqual(
            set(events.participants(api.channel_for(protocol.decode(new["chat"])), self.bot)),
            {self.bot, self.alice, self.bob},
        )
        target = frappe.get_doc(
            {"doctype": "Raven Channel", "channel_name": key, "workspace": workspace.name, "type": "Private"}
        ).insert(ignore_permissions=True)
        read = {"channel_name": key, "viewer": self.alice, "count": 10}
        with self.assertRaises(frappe.PermissionError):
            api.history(channel, read, self.bot)
        frappe.get_doc(
            {"doctype": "Raven Channel Member", "channel_id": target.name, "user_id": self.alice}
        ).insert(ignore_permissions=True)
        send_message(target.name, "launch status")
        hits = api.history(
            channel, {"viewer": self.alice, "match": "LAUNCH", "search_all": True, "count": 10}, self.bot
        )
        self.assertEqual([row["text"] for row in hits["messages"]], [f"#{key} · launch status"])
        destination = api.resolve(channel, {"viewer": self.alice, "channel": key}, self.bot)
        self.assertEqual(protocol.decode(destination["chat"]), target.name)
        item = api.post(
            target,
            {
                "body": "test",
                "files": [{"name": "sample.txt", "content": "YWJj"}],
                "client_message_id": "doc",
            },
            self.config,
        )
        info = api.attachment(channel, {**read, **item}, self.bot)
        self.assertEqual(info["size_bytes"], 3)
        self.assertEqual(info["content_type"], "text/plain")
        self.assertEqual(api.history(channel, read, self.bot)["messages"][-1]["files"], [info["name"]])
        with self.assertRaises(frappe.PermissionError):
            api.attachment(channel, {"viewer": self.alice, **item}, self.bot)
        self.assertEqual(api.history(channel, read, self.bot)["messages"][-1]["id"], item["message_id"])
