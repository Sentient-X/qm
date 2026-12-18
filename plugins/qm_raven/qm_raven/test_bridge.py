import json
import time
from unittest import TestCase
from unittest.mock import patch

import frappe
from raven.api.raven_channel import create_direct_message_channel
from raven.api.raven_message import send_message
from werkzeug.wrappers import Request

from qm_raven import api, erp, events, protocol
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
                    first_name=email.split("@")[0],
                    email=email,
                    send_welcome_email=0,
                    roles=[{"role": "Raven User"}, {"role": "Desk User"}],
                )
            ).insert()
        frappe.set_user(self.alice)

    def test_private_chat(self):
        dm = create_direct_message_channel(self.bot)
        with patch.object(frappe, "enqueue") as enqueue, patch("requests.Session.post") as send:
            send.return_value.status_code = 200
            message = send_message(dm, "hello")
            job = next(
                c.kwargs for c in enqueue.call_args_list if c.args and c.args[0] == "qm_raven.events.deliver"
            )
            self.assertTrue(job.pop("enqueue_after_commit"))
            events.deliver(**job)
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
        frappe.set_user(self.bob)
        self.assertEqual(json.loads(erp.list_documents("ToDo", filters={"name": todo.name})), [])
        with self.assertRaises(frappe.PermissionError):
            erp.get_document("ToDo", todo.name)
