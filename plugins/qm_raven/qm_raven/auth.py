import frappe

ERP_PATH = "/api/method/qm_raven.erp.handle_mcp"
RAVEN_PATH = "/api/method/qm_raven.api.dispatch"


def restrict_access():
    config = frappe.conf.get("qm_raven") or {}
    path = frappe.request.path
    if frappe.session.user == config.get("user"):
        if path != RAVEN_PATH or frappe.form_dict.get("cmd"):
            raise frappe.PermissionError
        return
    client = frappe.conf.get("qm_erp_client")
    scheme, _, token = frappe.get_request_header("Authorization", "").partition(" ")
    if not client or scheme.lower() != "bearer" or not token:
        if path == ERP_PATH:
            raise frappe.PermissionError
        return
    is_erp = frappe.db.get_value("OAuth Bearer Token", token, "client") == client
    if is_erp != (path == ERP_PATH) or (is_erp and frappe.form_dict.get("cmd")):
        raise frappe.PermissionError
