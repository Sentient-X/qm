import base64
import hashlib
import hmac
import time


def encode(value):
    return base64.urlsafe_b64encode(value.encode()).decode().rstrip("=")


def decode(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)).decode()


def number(value):
    return str(int.from_bytes(value.encode(), "big"))


def name(value):
    n = int(value)
    return n.to_bytes((n.bit_length() + 7) // 8, "big").decode()


def signature(secret, at, body):
    return "v0=" + hmac.digest(secret.encode(), f"v0:{at}:{body}".encode(), hashlib.sha256).hex()


def verify(settings, headers, body, path):
    account = headers.get("X-Agent-App-Account")
    at = headers.get("X-Agent-App-Request-Timestamp", "")
    if not at.isdecimal() or abs(time.time() - int(at)) > 300 or account != settings["tenant"]:
        return False
    expected = signature(settings["secret"], at, f"{account}:{path}:{body}")
    return hmac.compare_digest(expected, headers.get("X-Agent-App-Signature", ""))
