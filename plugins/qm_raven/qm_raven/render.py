import html
import re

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
    names = "|".join(re.escape(alias) for alias in sorted(people, key=len, reverse=True))
    pattern = re.compile(r"(?<![\w@])@(" + names + r")(?![\w@-])")
    soup = BeautifulSoup(text, "html.parser")
    for node in list(soup.find_all(string=pattern)):
        if node.find_parent(["pre", "code", "a"]):
            continue
        start = 0
        for match in pattern.finditer(node):
            alias = match[1]
            if not people[alias]:
                continue
            mention = soup.new_tag(
                "span", attrs={"data-type": "userMention", "data-id": people[alias], "data-label": alias}
            )
            mention.string = match[0]
            node.insert_before(node[start : match.start()], mention)
            start = match.end()
        if start:
            node.replace_with(node[start:])
    return str(soup)
