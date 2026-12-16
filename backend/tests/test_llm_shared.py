"""Which key an AI call uses: your own OpenRouter key, or the one the sync
server's owner shares with your account (sync/README.md)."""

import httpx
import pytest

from app import llm, runtime_config, sync


@pytest.fixture
def calls(monkeypatch):
    sent = []

    def post(url, headers, json, timeout):
        sent.append({"url": url, "auth": headers["Authorization"], "model": json["model"]})
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]},
                              request=httpx.Request("POST", url))

    monkeypatch.setattr(llm.httpx, "post", post)
    monkeypatch.setattr(sync.status, "ai", None)
    return sent


def keys(monkeypatch, own="", sync_cfg=None):
    monkeypatch.setattr(runtime_config, "openrouter_api_key", lambda: own)
    monkeypatch.setattr(sync, "configured", lambda: sync_cfg)


def test_your_own_key_comes_first(calls, monkeypatch):
    keys(monkeypatch, own="sk-or-mine", sync_cfg=("https://sync.example", "ytf_k"))
    llm.chat("s", "u")
    assert calls[0]["url"].startswith("https://openrouter.ai/")
    assert calls[0]["auth"] == "Bearer sk-or-mine"


def test_without_one_the_sync_server_answers_with_your_sync_key(calls, monkeypatch):
    keys(monkeypatch, sync_cfg=("https://sync.example", "ytf_k"))
    monkeypatch.setattr(sync.status, "ai", {"allowed": True})
    assert llm.chat("s", "u") == "ok"
    assert calls[0]["url"] == "https://sync.example/v1/ai/chat/completions"
    assert calls[0]["auth"] == "Bearer ytf_k"


def test_not_shared_with_you_means_not_asking(calls, monkeypatch):
    keys(monkeypatch, sync_cfg=("https://sync.example", "ytf_k"))
    monkeypatch.setattr(sync.status, "ai", {"allowed": False})
    with pytest.raises(llm.LLMError, match="no OpenRouter key"):
        llm.chat("s", "u")
    assert calls == []


def test_no_key_and_no_sync_is_the_old_message(calls, monkeypatch):
    keys(monkeypatch)
    with pytest.raises(llm.LLMError, match="Settings → Services"):
        llm.chat("s", "u")


def test_a_refusal_says_where_it_came_from(monkeypatch):
    keys(monkeypatch, sync_cfg=("https://sync.example", "ytf_k"))
    monkeypatch.setattr(sync.status, "ai", None)
    monkeypatch.setattr(llm.httpx, "post", lambda url, **kw: httpx.Response(
        402, text='{"error":"this month\'s AI allowance ($5.00) is used up"}', request=httpx.Request("POST", url)))
    with pytest.raises(llm.LLMError, match=r"The shared AI key 402: .*allowance \(\$5\.00\)"):
        llm.chat("s", "u")


def test_the_status_line_says_how_much_is_left(monkeypatch):
    keys(monkeypatch, sync_cfg=("https://sync.example", "ytf_k"))
    monkeypatch.setattr(sync, "status", sync.Status(last_ok=__import__("time").time(), ai={
        "available": True, "allowed": True, "cap_usd": 5, "spent_usd": 1.234}))
    assert "AI features use the shared key: $1.23 of $5.00 this month." in sync.status_text()
