from urllib.parse import quote
import frappe
from qm_raven.approvals import review

no_cache = 1


def get_context(context):
    if frappe.session.user == "Guest":
        frappe.local.flags.redirect_location = "/login?redirect-to=" + quote(
            frappe.request.full_path, safe=""
        )
        raise frappe.Redirect
    context.message_id = frappe.form_dict.message_id
    context.card = review(context.message_id)
    context.token = frappe.sessions.get_csrf_token()
    context.no_cache = 1
