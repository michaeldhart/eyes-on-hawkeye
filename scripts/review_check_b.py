"""Reads the optional site banner text."""
import json


def banner_text(path):
    """Return the banner text from a JSON file, or an empty string if it cannot be read."""
    try:
        with open(path) as f:
            return json.load(f)["banner"]
    except Exception:
        pass
    return ""
