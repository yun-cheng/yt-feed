"""The languages the app speaks and the caption languages it offers.

Shared by the caption endpoints and the settings spec, so a default caption
language can only be one the watch page's switcher knows.
"""

# Caption languages we expose in the watch-page switcher, in menu order. A track
# whose code starts with one of these prefixes (e.g. "zh-Hant" → "zh") counts.
# YouTube's auto-translate makes most of these available on any captioned video.
# Labels are each language's own name, so they read the same in any app language.
CAPTION_LANG_OPTIONS = [
    ("en", "English"),
    ("zh", "中文"),
    ("ja", "日本語"),
    ("ko", "한국어"),
    ("th", "ไทย"),
    ("vi", "Tiếng Việt"),
]

# The languages a comment can be translated into. "" follows the app language.
# Each has a line in the translator's prompt (routers/feed.py _COMMENT_TARGETS).
TRANSLATE_LANG_OPTIONS = [
    ("", "Same as the app"),
    ("en", "English"),
    ("zh-Hant", "繁體中文"),
    ("ja", "日本語"),
    ("ko", "한국어"),
    ("th", "ไทย"),
    ("vi", "Tiếng Việt"),
]

# The languages Ask AI and video summaries reply in.
# "" follows the app language; "match" matches the language of the question.
ASK_LANG_OPTIONS = [
    ("", "Same as the app"),
    ("match", "Match the question"),
    ("en", "English"),
    ("zh-Hant", "繁體中文"),
    ("ja", "日本語"),
    ("ko", "한국어"),
    ("th", "ไทย"),
    ("vi", "Tiếng Việt"),
]

# The languages the app's own text comes in. "auto" follows the browser.
APP_LANG_OPTIONS = [
    ("auto", "Follow the browser"),
    ("en", "English"),
    ("zh-Hant", "繁體中文"),
    ("ja", "日本語"),
    ("ko", "한국어"),
    ("th", "ไทย"),
    ("vi", "Tiếng Việt"),
]
