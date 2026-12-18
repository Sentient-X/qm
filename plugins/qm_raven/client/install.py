import argparse
from pathlib import Path

source = Path(__file__).parent
web = Path("frontend/src/components/feature/chat/ChatMessage")
mobile = Path("apps/mobile/components/features/chat-stream")


def plan(root, remove):
    edits = {}
    for directory, template, files in [
        (web, "web", ["MessageItem.tsx"]),
        (mobile, "mobile", ["MessageItem.tsx", "BaseMessageItem.tsx"]),
    ]:
        target = root / directory
        for filename, src in [
            ("QMReview.tsx", template + ".tsx.in"),
            ("useQMReview.ts", "useQMReview.ts.in"),
        ]:
            path = target / filename
            content = (source / src).read_text()
            if path.exists() and path.read_text() != content:
                raise SystemExit(f"Existing custom file at {path}")
            if not remove or path.exists():
                edits[path] = None if remove else content
        for filename in files:
            path = target / filename
            content = path.read_text()
            anchor = "{message.message_type === 'Poll' && <PollMessageBlock message={message}"
            if content.count(anchor) != 1:
                raise SystemExit(f"Raven renderer changed at {path}")
            prefix = "import { QMReview } from './QMReview'\n"
            render = "{message.text?.includes('/qm-review?message_id=') && <QMReview key={message.name} id={message.name} />}"
            if (prefix in content) != (render in content):
                raise SystemExit(f"Incomplete Raven integration at {path}")
            if remove:
                edits[path] = content.removeprefix(prefix).replace(render, "")
            elif render not in content:
                edits[path] = prefix + content.replace(anchor, render + anchor)
    for directory in [web.parent / "ChatInput/TypingIndicator", mobile.parent / "chat/ChatInput"]:
        path = root / directory / "TypingIndicator.tsx"
        hook = path.with_name("useQMActivity.ts")
        src = (source / "useQMActivity.ts.in").read_text()
        if hook.exists() and hook.read_text() != src:
            raise SystemExit(f"Existing custom file at {hook}")
        if not remove or hook.exists():
            edits[hook] = None if remove else src
        content = path.read_text()
        prefix = "import { useQMActivity } from './useQMActivity'\n"
        anchor = "    if (typingString === '') return null"
        original = "const typingString = useMemo"
        human = "const humanTyping = useMemo"
        combined = (
            "    const typingString = [humanTyping, useQMActivity(channel)].filter(Boolean).join(' · ')\n"
        )
        installed = content.startswith(prefix)
        if (
            content.count(anchor) != 1
            or content.count(combined) != int(installed)
            or content.count(original) != int(not installed)
            or content.count(human) != int(installed)
        ):
            raise SystemExit(f"Raven typing indicator changed at {path}")
        if remove:
            edits[path] = content.removeprefix(prefix).replace(combined, "").replace(human, original)
        elif not installed:
            edits[path] = prefix + content.replace(original, human).replace(anchor, combined + anchor)
    return edits


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("raven", type=Path)
    parser.add_argument("--remove", action="store_true")
    args = parser.parse_args()
    for file, body in plan(args.raven, args.remove).items():
        if body is None:
            file.unlink()
        else:
            file.write_text(body)
