from pydantic import model_validator
from pydantic_settings import BaseSettings
from pathlib import Path



# This project's own sync server: the default for `sync_url`.
DEFAULT_SYNC_URL = "https://ytfeed-sync.yuncheng-dev.workers.dev"

class Settings(BaseSettings):
    # --- Paths ---
    project_root: str = str(Path(__file__).resolve().parent.parent.parent)

    # Everything this app writes, under one directory — the database, the
    # downloads, the OAuth token, the generated session key. One directory
    # because a container needs exactly one mounted volume to survive a rebuild,
    # and because "what do I back up" should have a one-line answer.
    #
    # `DATA_DIR` moves the whole lot. `DB_PATH` and `CONFIG_DIR` still override
    # individually (the test harness sets both), which is why those two are
    # filled in below rather than defaulted here: a default computed in the class
    # body would be frozen against the DEFAULT data_dir and would ignore the env.
    data_dir: str = str(Path(project_root) / "data")
    db_path: str = ""
    config_dir: str = ""

    # --- OAuth (optional, only for initial subscription import) ---
    # A bootstrap default only. The live values are stored in the database and
    # set from Settings → Services — see app/runtime_config.py, which reads
    # these when nothing has been stored.
    google_client_id: str = ""
    google_client_secret: str = ""

    # --- Session ---
    # Signs the sign-in cookie. Changing it signs everybody out, which is also
    # the only revocation this app has — deliberately, at this scale.
    #
    # No default value, and that is the point: a published default is a key
    # everybody has, and a cookie signed with it can be forged by anyone who has
    # read this file. Left empty, `bootstrap.prepare` writes a random one into
    # the data directory on first boot, so no deployment can ship with a key its
    # author already knows.
    secret_key: str = ""

    # Who may sign in, as a comma-separated list of Google account emails.
    # An explicit override. Left empty, admission depends on whether this app has
    # an owner yet and on `open_signup` below — see `may_sign_in` in auth.py.
    allowed_emails: str = ""

    # Reopen admission to anyone who can reach the server, which is what a
    # LAN-only bind already means: the network is the perimeter, and a list of
    # emails protects nothing a private address doesn't. Off by default, because
    # the same default on a public URL hands the app to whoever finds it.
    open_signup: bool = False

    # Where the browser should land after signing in, and the origin the app is
    # served from. Also what CORS allows.
    app_origin: str = "http://localhost:5173"

    # Where this deployment answers from, as people outside it type it — the one
    # value a deployer has to set. It decides whether the session cookie is
    # marked `Secure` (see main.py): https means the cookie must never travel in
    # clear, and http on a real hostname means it would be dropped if it were.
    # Empty falls back to `app_origin`.
    public_url: str = ""

    # --- YouTube extraction (yt-dlp) ---
    # Route yt-dlp's requests through a proxy, for a host whose address YouTube
    # refuses. Bootstrap default; normally set from Settings → Services. Kept
    # as env too because it is the one value you may want in place BEFORE first
    # boot: the first scan starts 30 seconds in, and on a blocked address that is
    # a scan that fetches nothing.
    youtube_proxy: str = ""

    # --- Search (Meilisearch companion service) ---
    meili_url: str = "http://127.0.0.1:7700"
    # Bootstrap default; the live value lives in the database. Empty = dev mode
    # (no auth), which is what the bundled compose runs — Meili is reachable
    # only from inside the compose network there.
    meili_master_key: str = ""

    # --- LLM (OpenRouter — shared by AI features like channel tagging) ---
    # Bootstrap default. Normally set from Settings → Services instead; see
    # app/runtime_config.py for which wins.
    openrouter_api_key: str = ""
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    # Channel/video tagging runs in the background, so latency doesn't matter.
    llm_tagging_model: str = "deepseek/deepseek-v4-flash"
    # Ask AI and background card summaries (routers/ask.py, routers/summaries.py).
    llm_ask_model: str = "anthropic/claude-haiku-5.5"
    # Subtitle translation (watch page "AI translate") is read while the video
    # plays, so it's picked for speed instead: measured over 4 runs of the same
    # 10-line batch, gemini-2.5-flash-lite held a 1.6s median against 5.0s for
    # deepseek-v4-flash at the same ~$0.0001 per batch. Gemini mangled batches
    # when it was first tried, but that was our input (cue fragments, not whole
    # sentences) — see _to_sentences — and it went 10/10 once that was fixed.
    # Google retired 2.5-flash-lite in Dec 2026 (OpenRouter still lists it but
    # answers 404); 3.1-flash-lite held the same 1.6s median, 4/4 batches
    # parsed. 3.5-flash-lite can't turn reasoning off, so it's slower.
    llm_translate_model: str = "google/gemini-3.1-flash-lite"
    # Tried when the model above fails, which is how a retired model shows up:
    # an error on every call, and subtitles that silently never came. The
    # runner-up in the same test, 3.0s median, at about a third of the price.
    # Empty turns it off.
    llm_translate_fallback_model: str = "deepseek/deepseek-v4.1-flash"

    # --- Local speech-to-text (see app/asr.py) ---
    # For the videos YouTube has no caption track for at all. Optional and NOT
    # in requirements.txt: mlx-whisper is Apple-Silicon only, so the feature
    # advertises itself through asr.available() and simply isn't offered
    # elsewhere. `pip install mlx-whisper opencc-python-reimplemented` turns it
    # on — see the note at the foot of requirements.txt.
    #
    # large-v3-turbo rather than large-v3: measured on an M4 it holds ~8.6x
    # realtime with word timestamps on, which is the whole reason the transcript
    # can stay ahead of playback, and its Mandarin was clean enough to read
    # as-is. The key is part of the stored track's identity, so pointing this at
    # a bigger model adds a track beside the old rather than reinterpreting it.
    asr_model: str = "mlx-community/whisper-large-v3-turbo"

    # --- Archive fill (deep per-channel history; see app/archive.py) ---
    # Off by default: switching it on commits the API quota and the disk for
    # every channel's whole back catalogue, which should be a thing you chose
    # rather than something a deploy started. The per-channel "fetch the rest"
    # action works either way — this flag only governs the unattended sweep.
    archive_fill_enabled: bool = False

    # Set by the Mac app (desktop/services.js) for the backend it runs. Said in
    # /api/health, which is how the browser extension knows to open videos here,
    # bringing the app forward, rather than in a browser tab.
    ytfeed_desktop: bool = False
    # Loopback endpoint in the Mac app's Electron process and its per-launch
    # token, backing POST /api/desktop/open so the Chrome extension can open a
    # video tab directly without per-site ytfeed:// prompts.
    ytfeed_desktop_open_url: str = ""
    ytfeed_desktop_open_token: str = ""
    # The Mac app opens on the welcome screen (sign in to a sync server) until
    # it's connected: GET /api/sync/welcome. Off for the desktop smoke test.
    sync_required: bool = True

    # A Node to run yt-dlp's challenge scripts with, beside the deno it looks
    # for by default. The Mac app sets it to its own (Electron runs as Node),
    # so a Mac without Homebrew's deno gets every format too.
    ytdlp_node_path: str = ""

    # Sync with your other Macs (app/sync.py). Normally set in Settings →
    # Services; these are the bootstrap defaults, as for the other keys.
    # The address starts at this project's own server, so a new install only
    # has to sign in. That server lets in only the Google accounts its owner adds
    # on the Admin page (sync/README.md, "Sharing with friends"); anyone running
    # their own puts its address here instead, or SYNC_URL= in .env for none.
    sync_url: str = DEFAULT_SYNC_URL
    sync_key: str = ""
    sync_admin_key: str = ""

    model_config = {"env_file": ".env", "extra": "ignore"}

    @model_validator(mode="after")
    def _derive_paths(self):
        """Fill the paths that follow `data_dir`, unless they were set outright.

        After validation rather than as class-body defaults, because a default is
        evaluated once when the class is built — against the DEFAULT `data_dir` —
        so `DATA_DIR=/data` would move the directory and leave the database
        behind in it. Here both env vars work, and `DB_PATH` / `CONFIG_DIR` keep
        winning individually, which is what the test harness relies on.
        """
        if not self.db_path:
            self.db_path = str(Path(self.data_dir) / "youtube_feed.db")
        if not self.config_dir:
            self.config_dir = str(Path(self.data_dir) / "config")
        return self

    @property
    def secret_key_path(self) -> str:
        """Where the generated session key is kept when none was configured."""
        return str(Path(self.data_dir) / "secret_key")

    @property
    def setup_token_path(self) -> str:
        """The one-time token that claims an unclaimed deployment."""
        return str(Path(self.data_dir) / "setup-token")

    @property
    def cookies_path(self) -> str:
        """The yt-dlp cookie jar, written from the stored setting.

        yt-dlp takes a path, not a string, so the value pasted into Settings has
        to land on disk somewhere. Under `config_dir` with the OAuth token, which
        is the other credential this app keeps as a file.
        """
        return str(Path(self.config_dir) / "youtube_cookies.txt")

    @property
    def downloads_dir(self) -> str:
        # These three follow the DATABASE rather than `data_dir`. The same
        # directory in every real deployment, and deliberately so where it isn't:
        # `DB_PATH` alone is enough to move a whole feed somewhere else, media
        # included, which is what makes it a usable escape hatch rather than one
        # setting out of four.
        return str(Path(self.db_path).parent / "downloads")

    @property
    def asr_audio_dir(self) -> str:
        """Scratch space for audio a transcription job is working through.

        A cache only: each file is deleted when its job finishes, and a job that
        died mid-way re-fetches in about a second. What survives is the cues.
        """
        return str(Path(self.db_path).parent / "asr-audio")

    @property
    def live_chat_dir(self) -> str:
        """Chat replays of finished streams, one trimmed file per video, kept:
        a replay never changes, and fetching one takes about 30 seconds."""
        return str(Path(self.db_path).parent / "live_chat")

    @property
    def local_thumbs_dir(self) -> str:
        """Poster frames extracted from local-folder videos (see routers/local.py)."""
        return str(Path(self.db_path).parent / "local_thumbs")

    @property
    def categories_path(self) -> str:
        return str(Path(self.config_dir) / "categories.yaml")

    @property
    def subscriptions_path(self) -> str:
        return str(Path(self.config_dir) / "subscriptions.yaml")


settings = Settings()