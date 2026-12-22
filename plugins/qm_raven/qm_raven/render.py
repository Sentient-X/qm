import html

import frappe
from bs4 import BeautifulSoup
from raven.utils import get_channel_members

from qm_raven.events import parent


def render(body, channel):
    text = frappe.utils.md_to_html(html.escape(body, quote=False))
    if "@" not in body:
        return text
    root, _ = parent(channel)
    ids = list(get_channel_members(root.name))
    people = {}
    for row in frappe.get_all(
        "Raven User",
        filters={"name": ["in", ids], "enabled": 1, "type": "User"},
        fields=["name", "full_name"],
    ):
        if row.name == frappe.session.user:
            continue
        for alias in {row.name, row.full_name}:
            if alias:
                people[alias] = None if alias in people else row.name
    if not people:
        return text
    lengths = sorted({len(alias) for alias in people}, reverse=True)
    soup = BeautifulSoup(text, "html.parser")
    for node in list(soup.find_all(string=lambda s: s and "@" in s)):
        if node.find_parent(["pre", "code", "a"]):
            continue
        start = 0
        for pos, char in enumerate(node):
            if pos < start or char != "@" or (pos and (node[pos - 1].isalnum() or node[pos - 1] in "_@")):
                continue
            for length in lengths:
                end = pos + length + 1
                if end > len(node) or (end < len(node) and (node[end].isalnum() or node[end] in "_@-")):
                    continue
                alias = node[pos + 1 : end]
                if alias not in people:
                    continue
                if people[alias]:
                    mention = soup.new_tag(
                        "span",
                        attrs={"data-type": "userMention", "data-id": people[alias], "data-label": alias},
                    )
                    mention.string = node[pos:end]
                    node.insert_before(node[start:pos], mention)
                    start = end
                break
        if start:
            node.replace_with(node[start:])
    return str(soup)
