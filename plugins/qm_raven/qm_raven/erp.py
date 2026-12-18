import frappe
from frappe import client
from frappe.model import get_permitted_fields
from frappe_mcp import MCP
from werkzeug.wrappers import Response

FRAPPE_PAGE_SIZE = 20
QM_RESULT_CHARS = 100_000 - 1_000

server = MCP(name="qm-erp")
read = {"readOnlyHint": True, "destructiveHint": False}


def allowed(doctype):
    return (
        isinstance(doctype, str)
        and doctype in frappe.conf.get("qm_erp_doctypes", [])
        and frappe.has_permission(doctype, "read")
    )


def columns(doctype):
    if not allowed(doctype):
        raise frappe.PermissionError("Record type unavailable")
    meta = frappe.get_meta(doctype)
    if meta.istable or meta.issingle or meta.is_virtual:
        raise frappe.PermissionError("Only ordinary records are available")
    visible = set(get_permitted_fields(doctype, permission_type="read", ignore_virtual=True))
    fields = {"name": "ID", "modified": "Last modified"}
    fields.update(
        {
            df.fieldname: df.label
            for df in meta.fields
            if df.fieldname in visible
            and not df.hidden
            and df.fieldtype not in ("Password", "Table", "Table MultiSelect")
        }
    )
    return fields


@server.tool(description="Find ERP record types you can read by partial name.", annotations=read)
def search_doctypes(query: str = ""):
    return [
        dt
        for dt in frappe.conf.get("qm_erp_doctypes", [])
        if query.casefold() in dt.casefold() and allowed(dt)
    ]


@server.tool(description="List available field names and labels for one ERP record type.", annotations=read)
def describe_doctype(doctype: str):
    return columns(doctype)


@server.tool(
    description="Page through ERP records using start and limit. Supply field names and exact field-value filters from describe_doctype.",
    annotations=read,
)
def list_documents(
    doctype: str,
    fields: list[str] | None = None,
    filters: dict | None = None,
    start: int = 0,
    limit: int = FRAPPE_PAGE_SIZE,
):
    available = columns(doctype)
    fields = fields or ["name", "modified"]
    filters = filters or {}
    if (
        not isinstance(fields, list)
        or not isinstance(filters, dict)
        or any(k not in available for k in [*fields, *filters])
        or not all(isinstance(v, (str, int, float)) for v in filters.values())
    ):
        raise frappe.ValidationError("Use visible fields and exact values only")
    if start < 0 or limit < 1:
        raise frappe.ValidationError("Use a nonnegative start and positive limit")
    rows = []
    remaining = QM_RESULT_CHARS - 2
    while len(rows) < limit:
        size = min(FRAPPE_PAGE_SIZE, limit - len(rows))
        page = client.get_list(
            doctype,
            fields=fields,
            filters=filters,
            order_by="modified desc, name desc",
            limit_start=start + len(rows),
            limit_page_length=size,
        )
        for row in page:
            encoded = frappe.as_json(row, indent=None)
            remaining -= len(encoded) + int(bool(rows))
            if remaining < 0:
                raise frappe.ValidationError(
                    "Result exceeds the chat tool budget. Request fewer records or fields."
                )
            rows.append(encoded)
        if len(page) < size:
            break
    return "[" + ",".join(rows) + "]"


@server.tool(description="Read the visible fields of an ERP document by its exact name.", annotations=read)
def get_document(doctype: str, name: str):
    fields = columns(doctype)
    if not isinstance(name, str) or not name:
        raise frappe.ValidationError("A record name is required")
    doc = client.get(doctype, name)
    return frappe.as_json({key: doc[key] for key in fields if key in doc})


@frappe.whitelist(methods=["GET", "POST"], xss_safe=True)
def handle_mcp():
    if frappe.session.user in ("Guest", "Administrator", (frappe.conf.get("qm_raven") or {}).get("user")):
        raise frappe.PermissionError
    from qm_raven.auth import ERP_PATH

    if frappe.request.path != ERP_PATH or not frappe.conf.get("qm_erp_client"):
        raise frappe.PermissionError
    return server.handle(frappe.request, Response())
