"""How loud a file is, for balanced volume: measured once, kept until it changes.

ffmpeg itself is stubbed; what's read out of its report is checked on a real one.
"""

import os
import subprocess

import pytest

from app import loudness
from app.models import Download
from app.routers import downloads

REPORT = """Input #0, wav, from 'a.wav':
  Stream #0:0: Audio: pcm_s16le, 48000 Hz, stereo
[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         {i} LUFS
    Threshold: -35.1 LUFS
"""


def ffmpeg_says(monkeypatch, stderr):
    monkeypatch.setattr(loudness.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, "", stderr))


@pytest.mark.parametrize("stderr, lufs", [
    (REPORT.format(i="-25.1"), -25.1),
    (REPORT.format(i="-70.0"), loudness.SILENT),
    ("Input #0, mov, from 'a.mp4':\n  Stream #0:0: Video: h264\n", loudness.SILENT),  # no sound in it
    ("a.mp4: Invalid data found when processing input\n", None),
])
def test_what_ffmpeg_reports(monkeypatch, stderr, lufs):
    ffmpeg_says(monkeypatch, stderr)
    assert loudness._measure("a.mp4") == lufs


def test_no_ffmpeg_is_not_an_answer(monkeypatch):
    def gone(*a, **k):
        raise FileNotFoundError("ffmpeg")
    monkeypatch.setattr(loudness.subprocess, "run", gone)
    assert loudness._measure("a.mp4") is None


@pytest.fixture
def measured(monkeypatch):
    """Files measured, in order; `measured.says` is what the next comes to."""
    class Calls(list):
        says: float | None = -21.5
    calls = Calls()
    monkeypatch.setattr(loudness, "_measure", lambda path: (calls.append(os.path.basename(path)), calls.says)[1])
    return calls


@pytest.fixture
def a_file(tmp_path, monkeypatch):
    monkeypatch.setattr("app.routers.local._start_probe", lambda folder_id: None)
    path = tmp_path / "a.mp4"
    path.write_bytes(b"fake")
    return path


async def add(client, path) -> str:
    r = await client.post("/api/local/folders", json={"path": str(path.parent)})
    return r.json()["videos"][0]["id"]


async def test_a_local_file_is_measured_once_until_it_changes(client, a_file, measured):
    url = f"/api/local/videos/{await add(client, a_file)}/loudness"
    assert (await client.get(url)).json() == {"lufs": -21.5}
    assert (await client.get(url)).json() == {"lufs": -21.5}
    assert measured == ["a.mp4"]

    a_file.write_bytes(b"another recording")
    await add(client, a_file)
    measured.says = -9.0
    assert (await client.get(url)).json() == {"lufs": -9.0}


async def test_silence_is_remembered_and_a_failure_is_asked_again(client, a_file, measured):
    url = f"/api/local/videos/{await add(client, a_file)}/loudness"
    measured.says = None
    assert (await client.get(url)).json() == {"lufs": None}
    measured.says = loudness.SILENT
    assert (await client.get(url)).json() == {"lufs": None}
    assert (await client.get(url)).json() == {"lufs": None}
    assert len(measured) == 2


async def test_a_download_is_measured_once(client, db, tmp_path, monkeypatch, measured):
    monkeypatch.setattr(downloads, "_file_path", lambda vid: str(tmp_path / f"{vid}.mp4"))
    (tmp_path / "vid12345678.mp4").write_bytes(b"fake")
    db.add(Download(youtube_id="vid12345678", title="A Video", status="ready", filesize=4))
    await db.commit()
    for _ in range(2):
        assert (await client.get("/api/downloads/vid12345678/loudness")).json() == {"lufs": -21.5}
    assert len(measured) == 1


async def test_what_is_not_there_is_404(client, measured):
    assert (await client.get("/api/local/videos/nope/loudness")).status_code == 404
    assert (await client.get("/api/downloads/vid12345678/loudness")).status_code == 404
    assert measured == []
