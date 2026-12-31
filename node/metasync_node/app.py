"""MetaSync web UI — Flask, server-rendered, no build step.

Pages: dashboard (/), SoulSync connection (/settings/soulsync), pools
(/pools), payload preview (/preview). Local setup protection: the first
visit creates an admin password (stored hashed in the settings store);
every page except /health then requires login. /health stays public so
Docker healthchecks work.
"""
from __future__ import annotations

import hmac
import json
import os
import secrets
import time
from functools import wraps
from typing import Any

from flask import Flask, abort, flash, redirect, render_template, request, session, url_for
from werkzeug.security import check_password_hash, generate_password_hash

from . import __version__
from .hear import HearError
from .meta import enrichment as enrichment_view
from .service import NodeService, PairingError, PairingRateLimited, check_pool_url

# POST routes SoulSync calls (no browser session, no form): CSRF-exempt.
MACHINE_POST_PATHS = frozenset({
    "/local/pair/request", "/local/pair/claim",
    "/local/handoff/pool-key", "/local/disconnect",
    "/local/meta/preview", "/local/meta/query",
    "/local/catalog/publish", "/local/catalog/unpublish",
    "/local/hear/ingest", "/local/hear/remove",
    "/local/hear/config", "/local/hear/identify",
    "/local/social/profile", "/local/social/profile/reclaim",
    "/local/social/profile/rotate-code", "/local/social/presence",
    "/local/social/friends/request", "/local/social/friends/respond",
    "/local/social/friends/remove", "/local/social/friends/block",
    "/local/social/reports",
    "/local/social/messages", "/local/social/messages/ack",
})

LOGIN_MAX_FAILURES = 5
LOGIN_WINDOW_S = 300


def create_app(service: NodeService) -> Flask:
    app = Flask(__name__)
    app.secret_key = service.store.ui_secret()
    app.config["SESSION_COOKIE_HTTPONLY"] = True
    app.config["SESSION_COOKIE_SAMESITE"] = "Lax"

    store = service.store

    # CSRF: every browser form POST carries the session's token. The
    # session cookie alone is not enough — SameSite=Lax still sends it on
    # requests from any page on the same site, and SoulSync (port 8008) is
    # the same site as this UI (port 8790): a page there, or any other app
    # on this host, could otherwise post to /pools or /actions/dry-run as
    # the logged-in admin. The machine-to-machine routes SoulSync calls are
    # exempt: they authenticate with the local API key (or a pairing
    # code), never with the cookie. /local/pair/confirm is NOT one of them:
    # it is the dashboard's approve button.
    def csrf_token() -> str:
        token = session.get("csrf_token")
        if not token:
            token = secrets.token_urlsafe(32)
            session["csrf_token"] = token
        return token

    app.jinja_env.globals["csrf_token"] = csrf_token

    @app.before_request
    def check_csrf():
        if request.method != "POST" or request.path in MACHINE_POST_PATHS:
            return None
        sent = request.form.get("csrf_token") or request.headers.get("X-CSRF-Token") or ""
        expected = session.get("csrf_token") or ""
        if not expected or not hmac.compare_digest(str(sent), str(expected)):
            abort(400, description="This form expired or did not come from this page. Reload and try again.")
        return None

    def password_set() -> bool:
        return bool(store.settings.get("ui_password_hash"))

    def login_required(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            if not password_set():
                return redirect(url_for("setup"))
            if not session.get("ui_admin"):
                return redirect(url_for("login"))
            return view(*args, **kwargs)

        return wrapped

    def local_key_required(view):
        """Bearer auth for the machine-to-machine /local/* surface."""

        @wraps(view)
        def wrapped(*args, **kwargs):
            auth = request.headers.get("Authorization") or ""
            token = auth.removeprefix("Bearer ").strip() if auth.startswith("Bearer ") else ""
            if not service.verify_local_api_key(token):
                return {"ok": False, "error": "unauthorized"}, 401
            return view(*args, **kwargs)

        return wrapped

    def _json_body() -> dict[str, Any]:
        data = request.get_json(silent=True)
        return data if isinstance(data, dict) else {}

    @app.get("/health")
    def health():
        health = {"ok": True, "service": "metasync-node", "version": __version__}
        # The image build stamps the commit it was built from (Dockerfile
        # COMMIT_SHA), so a running node can say exactly what it is.
        commit = os.environ.get("METASYNC_COMMIT_SHA", "").strip()
        if commit:
            health["commit"] = commit
        return health

    @app.route("/setup", methods=["GET", "POST"])
    def setup():
        if password_set():
            return redirect(url_for("login"))
        if request.method == "POST":
            password = request.form.get("password", "")
            confirm = request.form.get("confirm", "")
            if len(password) < 8:
                flash("Use at least 8 characters.", "error")
            elif password != confirm:
                flash("Passwords do not match.", "error")
            else:
                store.settings["ui_password_hash"] = generate_password_hash(password)
                store.save_settings()
                session["ui_admin"] = True
                flash("Admin password set. This browser is now signed in.", "ok")
                return redirect(url_for("dashboard"))
        return render_template("setup.html")

    # Failed logins per client address, for a small brute-force brake: the
    # UI is often reachable from the whole LAN, and the password guards the
    # pool key and the SoulSync key.
    failed_logins: dict[str, list[float]] = {}

    @app.route("/login", methods=["GET", "POST"])
    def login():
        if not password_set():
            return redirect(url_for("setup"))
        if request.method == "POST":
            client_addr = request.remote_addr or "?"
            now = time.monotonic()
            recent = [t for t in failed_logins.get(client_addr, []) if now - t < LOGIN_WINDOW_S]
            if len(recent) >= LOGIN_MAX_FAILURES:
                failed_logins[client_addr] = recent
                flash("Too many wrong passwords. Wait a few minutes and try again.", "error")
                return render_template("login.html"), 429
            password = request.form.get("password", "")
            if check_password_hash(store.settings["ui_password_hash"], password):
                failed_logins.pop(client_addr, None)
                session.clear()
                session["ui_admin"] = True
                return redirect(url_for("dashboard"))
            failed_logins[client_addr] = [*recent, now]
            flash("Wrong password.", "error")
        return render_template("login.html")

    @app.get("/logout")
    def logout():
        session.clear()
        return redirect(url_for("login"))

    @app.get("/")
    @login_required
    def dashboard():
        offered = service.local_charts()
        charts = []
        for chart in offered["playlists"]:
            artists: list[str] = []
            for track in chart["tracks"]:
                for artist in track.get("artists") or []:
                    name = (artist or {}).get("name") if isinstance(artist, dict) else None
                    if name and name not in artists:
                        artists.append(name)
                if len(artists) >= 3:
                    break
            charts.append({
                "key": chart["key"], "name": chart["name"],
                "track_count": len(chart["tracks"]), "artists": artists[:3],
            })
        return render_template(
            "dashboard.html",
            status=service.status(),
            report_job=service.report_job(),
            local_key_once=session.pop("local_api_key_once", None),
            charts=charts,
            charts_week=offered["week"],
        )

    @app.get("/api/report-job")
    @login_required
    def report_job_status():
        job = service.report_job()
        if job is None:
            return {"exists": False, "status": None}
        return {"exists": True, **job}

    @app.get("/api/pairing-status")
    @login_required
    def pairing_status():
        pairing = service.pending_pairing()
        if pairing is None:
            return {
                "exists": False,
                "session_id": None,
                "pairing_code": None,
                "status": None,
                "expires_at": None,
            }
        return {
            "exists": True,
            "session_id": pairing.get("session_id"),
            "pairing_code": pairing.get("pairing_code"),
            "status": pairing.get("status"),
            "expires_at": pairing.get("expires_at"),
        }

    @app.get("/api/hear-activity")
    @login_required
    def hear_activity():
        # The Hear page's live poll. A UI-session route like the
        # other /api polls (report-job, pairing-status), NOT a
        # /local route: the browser never holds the local API key,
        # and this payload is the node's own activity, for the
        # node's own admin.
        return service.hear_activity()

    @app.post("/local-keys/regenerate")
    @login_required
    def local_key_regenerate():
        # The raw key is carried to exactly one dashboard render, where
        # it is shown once with a copy button. Only its hash persists.
        session["local_api_key_once"] = service.issue_local_api_key()
        flash("New MetaSync local API key created. Copy it now — it will not be shown again.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/local-keys/revoke")
    @login_required
    def local_key_revoke():
        service.revoke_local_api_key()
        session.pop("local_api_key_once", None)
        flash("MetaSync local API key revoked.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/local/pair/confirm")
    @login_required
    def pair_confirm():
        session_id = request.form.get("session_id", "")
        approved = request.form.get("decision") == "approve"
        try:
            result = service.confirm_pairing(session_id, approved)
            flash(
                "Pairing request approved. SoulSync can now complete the connection."
                if result["status"] == "approved"
                else "Pairing request rejected.",
                "ok",
            )
        except PairingError:
            flash("That pairing request is no longer available.", "error")
        return redirect(url_for("dashboard"))

    # -- machine-to-machine local API (SoulSync -> MetaSync) -----------------
    @app.post("/local/pair/request")
    def pair_request():
        try:
            return service.request_pairing(requested_from=request.remote_addr)
        except PairingRateLimited:
            return {"ok": False, "error": "rate_limited"}, 429
        except PairingError:
            return {"ok": False, "error": "pairing_unavailable"}, 409

    @app.post("/local/pair/claim")
    def pair_claim():
        body = _json_body()
        try:
            return service.claim_pairing(
                str(body.get("session_id") or ""),
                str(body.get("pairing_code") or ""),
                str(body.get("soulsync_name") or ""),
                str(body.get("soulsync_url") or ""),
                str(body.get("soulsync_api_key") or ""),
            )
        except PairingError:
            return {"ok": False, "error": "unauthorized"}, 401

    @app.post("/local/handoff/pool-key")
    @local_key_required
    def local_handoff_pool_key():
        body = _json_body()
        try:
            return service.receive_pool_key(
                str(body.get("pool_url") or body.get("url") or ""),
                str(body.get("pool_api_key") or body.get("pool_key") or body.get("api_key") or ""),
                pool_name=str(body.get("pool_name") or body.get("name") or ""),
                pool_id=str(body["pool_id"]) if body.get("pool_id") else None,
            )
        except ValueError as err:
            return {"ok": False, "error": str(err)}, 400

    @app.get("/local/status")
    @local_key_required
    def local_status():
        return service.local_status()

    @app.post("/local/meta/preview")
    @local_key_required
    def local_meta_preview():
        # "What your node would answer": the responder's exact code
        # path over the local claims store, run locally — nothing is
        # sent anywhere. Body: a query dict, or {"query": {...}}.
        body = _json_body()
        query = body.get("query") if isinstance(body.get("query"), dict) \
            else body
        return service.preview_answers(query)

    @app.post("/local/meta/query")
    @local_key_required
    def local_meta_query():
        # The querier (DESIGN-METADATA §6): cache-first asking.
        # Body: {kind, mode: exact|text, subjects|terms}. Returns
        # the merged records AS THE COARSE DEPOT PROJECTION
        # (merge.project_for_depot: bucketed support, no origin
        # keys or batch ids — the step-8 contract) plus whether
        # the network was asked at all.
        body = _json_body()
        out = service.meta_query(body)
        return out, 200 if out.get("ok") else 400

    @app.get("/local/meta/record/<path:entry>")
    @local_key_required
    def local_meta_record(entry):
        # One subject's merged view from local data + cache only —
        # no relay traffic, served as the same coarse projection.
        # The entry may be a SoulID, a provider ref (deezer:3135556)
        # or a verified legacy alias.
        record = service.meta_record(entry)
        if record is None:
            return {"ok": False, "error": "not_found"}, 404
        return {"ok": True, "record": record}

    @app.get("/local/charts")
    @local_key_required
    def local_charts():
        # SoulSync's daily "Refresh MetaSync Charts" automation reads this.
        # Offers only: SoulSync shows them as playlists a person can open.
        return service.local_charts()

    @app.post("/local/catalog/publish")
    @local_key_required
    def local_catalog_publish():
        # SoulSync shares one of its playlists publicly: the entry JSON
        # is forwarded to every enabled pool, which scopes the write to
        # this node's publisher identity.
        payload, status = service.local_catalog_publish(_json_body())
        return payload, status

    @app.post("/local/catalog/unpublish")
    @local_key_required
    def local_catalog_unpublish():
        body = _json_body()
        payload, status = service.local_catalog_unpublish(
            str(body.get("entry_key") or ""))
        return payload, status

    @app.get("/local/catalog/search")
    @local_key_required
    def local_catalog_search():
        # SoulSync browses the public catalog: every enabled pool is
        # queried and the merged results dedupe by share_url.
        limit = request.args.get("limit", default=20, type=int)
        offset = request.args.get("offset", default=0, type=int)
        payload, status = service.local_catalog_search(
            request.args.get("q", ""),
            20 if limit is None else limit,
            0 if offset is None else offset,
            request.args.get("genre", ""),
            request.args.get("tag", ""),
        )
        return payload, status

    # -- Hear (song identification): SoulSync ingests the fp v1
    # blobs it computed and asks identifications through here; the
    # node stores, matches, answers and merges (design-hear.md).
    @app.post("/local/hear/ingest")
    @local_key_required
    def local_hear_ingest():
        try:
            return service.hear_ingest(_json_body())
        except HearError as err:
            return {"ok": False, "error": str(err)}, 400

    @app.post("/local/hear/remove")
    @local_key_required
    def local_hear_remove():
        try:
            return service.hear_remove(_json_body())
        except HearError as err:
            return {"ok": False, "error": str(err)}, 400

    @app.get("/local/hear/status")
    @local_key_required
    def local_hear_status():
        status = service.hear_status()
        return status, 200 if status["ok"] else 503

    @app.post("/local/hear/config")
    @local_key_required
    def local_hear_config():
        return service.hear_config(_json_body())

    @app.post("/local/hear/identify")
    @local_key_required
    def local_hear_identify():
        try:
            return service.hear_identify(_json_body())
        except HearError as err:
            return {"ok": False, "error": str(err)}, 400

    @app.post("/local/social/profile")
    @local_key_required
    def local_social_profile_publish():
        # SoulSync publishes one of its profiles: the profile fields
        # plus profile_key are forwarded to every enabled pool, which
        # scopes the write to this node's publisher identity.
        payload, status = service.local_social_publish_profile(_json_body())
        return payload, status

    @app.post("/local/social/profile/reclaim")
    @local_key_required
    def local_social_profile_reclaim():
        # After a portal key rotation: SoulSync's Ed25519-signed
        # reclaim payload ({"payload": {...}}, or the payload itself).
        body = _json_body()
        inner = body.get("payload")
        payload, status = service.local_social_reclaim_profile(
            inner if isinstance(inner, dict) else body)
        return payload, status

    @app.post("/local/social/profile/rotate-code")
    @local_key_required
    def local_social_profile_rotate_code():
        body = _json_body()
        payload, status = service.local_social_rotate_code(
            str(body.get("profile_key") or ""))
        return payload, status

    @app.delete("/local/social/profile")
    @local_key_required
    def local_social_profile_delete():
        body = _json_body()
        payload, status = service.local_social_delete_profile(
            str(body.get("profile_key") or ""))
        return payload, status

    @app.post("/local/social/presence")
    @local_key_required
    def local_social_presence_update():
        # Now Playing heartbeat: {profile_key, ...presence fields}.
        # The service debounces to one pool push per 5s per profile.
        body = _json_body()
        profile_key = str(body.get("profile_key") or "")
        presence = {k: v for k, v in body.items() if k != "profile_key"}
        payload, status = service.local_social_update_presence(profile_key, presence)
        return payload, status

    @app.delete("/local/social/presence")
    @local_key_required
    def local_social_presence_clear():
        body = _json_body()
        payload, status = service.local_social_clear_presence(
            str(body.get("profile_key") or ""))
        return payload, status

    @app.get("/local/social/search")
    @local_key_required
    def local_social_search():
        limit = request.args.get("limit", default=20, type=int)
        offset = request.args.get("offset", default=0, type=int)
        payload, status = service.local_social_search(
            request.args.get("q", ""),
            20 if limit is None else limit,
            0 if offset is None else offset,
        )
        return payload, status

    @app.get("/local/social/profile/<handle>")
    @local_key_required
    def local_social_profile_get(handle):
        payload, status = service.local_social_get_profile(
            handle, request.args.get("as_profile_key", ""))
        return payload, status

    @app.get("/local/social/profile/code/<code>")
    @local_key_required
    def local_social_profile_get_by_code(code):
        payload, status = service.local_social_get_profile_by_code(code)
        return payload, status

    @app.get("/local/social/friends")
    @local_key_required
    def local_social_friends_list():
        # Cached 15s per profile_key in the service; any friend
        # mutation (or a profile delete) invalidates it.
        payload, status = service.local_social_list_friends(
            request.args.get("profile_key", ""))
        return payload, status

    @app.post("/local/social/friends/request")
    @local_key_required
    def local_social_friends_request():
        body = _json_body()
        payload, status = service.local_social_request_friend(
            str(body.get("profile_key") or ""),
            str(body.get("target_handle") or ""),
            str(body.get("target_code") or ""),
        )
        return payload, status

    @app.post("/local/social/friends/respond")
    @local_key_required
    def local_social_friends_respond():
        body = _json_body()
        payload, status = service.local_social_respond_friend(
            str(body.get("profile_key") or ""),
            str(body.get("friendship_id") or ""),
            str(body.get("action") or ""),
        )
        return payload, status

    @app.post("/local/social/friends/remove")
    @local_key_required
    def local_social_friends_remove():
        body = _json_body()
        payload, status = service.local_social_remove_friend(
            str(body.get("profile_key") or ""),
            str(body.get("friendship_id") or ""),
        )
        return payload, status

    @app.post("/local/social/friends/block")
    @local_key_required
    def local_social_friends_block():
        body = _json_body()
        payload, status = service.local_social_block(
            str(body.get("profile_key") or ""),
            str(body.get("target_handle") or ""),
        )
        return payload, status

    @app.post("/local/social/reports")
    @local_key_required
    def local_social_reports():
        # SoulSync's report is forwarded untouched, like a sealed box
        payload, status = service.local_social_report(_json_body())
        return payload, status

    @app.post("/local/social/messages")
    @local_key_required
    def local_social_messages_send():
        # Sealed-box send: SoulSync's envelope is forwarded untouched;
        # the node never inspects ciphertext.
        payload, status = service.local_social_send_message(_json_body())
        return payload, status

    @app.get("/local/social/messages")
    @local_key_required
    def local_social_messages_fetch():
        payload, status = service.local_social_fetch_messages(
            request.args.get("profile_key", ""), request.args.get("cursor", ""))
        return payload, status

    @app.post("/local/social/messages/ack")
    @local_key_required
    def local_social_messages_ack():
        body = _json_body()
        payload, status = service.local_social_ack_messages(
            str(body.get("profile_key") or ""), body.get("ids"))
        return payload, status

    @app.get("/local/social/baselines")
    @local_key_required
    def local_social_baselines():
        # Global genre/obscurity baselines, cached 1h in the service.
        payload, status = service.local_social_baselines()
        return payload, status

    @app.post("/local/disconnect")
    @local_key_required
    def local_disconnect():
        body = _json_body()
        try:
            return service.disconnect_pool(str(body["pool_id"]) if body.get("pool_id") else None)
        except ValueError as err:
            return {"ok": False, "error": str(err)}, 404

    @app.post("/actions/report")
    @login_required
    def action_report():
        # The run happens on a background thread; the dashboard's live
        # progress card is where its status, steps, and errors show.
        before = service.report_job()
        job = service.start_report_job()
        if before and before.get("status") == "running" and before.get("id") == job.get("id"):
            flash("A report is already running. Its progress is on the dashboard.", "ok")
        else:
            flash("Report started. Its live progress is on the dashboard.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/actions/refresh")
    @login_required
    def action_refresh():
        outcome = service.run_refresh()
        flash("Playlist refresh finished. See pool status on the dashboard.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/actions/dry-run")
    @login_required
    def action_dry_run():
        store.settings["dry_run"] = request.form.get("dry_run") == "on"
        store.save_settings()
        flash(f"Dry run is now {'ON' if store.settings['dry_run'] else 'OFF'}.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/actions/start-sending")
    @login_required
    def action_start_sending():
        # The one-click way out of dry run, offered once a report is ready:
        # turn sending on and send the closed week's report right away (the
        # pool takes the closed week), so this install counts this week
        # instead of after next Monday's scheduled run.
        store.settings["dry_run"] = False
        store.save_settings()
        if not service.pools():
            flash("Sending is on. Join a pool on the Pools page and the weekly report goes out.", "ok")
            return redirect(url_for("dashboard"))
        service.start_report_job()
        flash("Sending is on. This week's report is going out now; its progress is below.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/actions/share-listening")
    @login_required
    def action_share_listening():
        store.settings["share_listening"] = request.form.get("share_listening") == "on"
        store.save_settings()
        flash(f"Listening signals are now {'ON' if store.settings['share_listening'] else 'OFF'}.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/actions/share-listen-tracks")
    @login_required
    def action_share_listen_tracks():
        store.settings["share_listen_tracks"] = request.form.get("share_listen_tracks") == "on"
        store.save_settings()
        flash(f"Track listening signals are now {'ON' if store.settings['share_listen_tracks'] else 'OFF'}.", "ok")
        return redirect(url_for("dashboard"))

    @app.post("/actions/share-churn")
    @login_required
    def action_share_churn():
        store.settings["share_churn"] = request.form.get("share_churn") == "on"
        store.save_settings()
        flash(f"Drop signals are now {'ON' if store.settings['share_churn'] else 'OFF'}.", "ok")
        return redirect(url_for("dashboard"))

    @app.route("/settings/soulsync", methods=["GET", "POST"])
    @login_required
    def soulsync_settings():
        current = store.settings.get("soulsync") or {}
        if request.method == "POST":
            action = request.form.get("action", "save")
            if action == "disconnect":
                # Local half of the unlink: drop the stored SoulSync address
                # and key. SoulSync's own Disconnect revokes the key on its
                # side; the flash says so rather than implying a full unlink.
                store.settings["soulsync"] = {"url": "", "api_key": ""}
                store.save_settings()
                flash(
                    "Disconnected here — MetaSync no longer holds a SoulSync address or key. "
                    "To unlink fully, also disconnect in SoulSync's MetaSync settings, which revokes the key.",
                    "ok",
                )
            elif action == "test_saved":
                try:
                    test_result = service.test_soulsync()
                    flash(f"Connected. SoulSync answered with {test_result['watchlist_artists']} watchlist artists.", "ok")
                except Exception as err:
                    flash(f"Connection test failed: {err}", "error")
            else:
                url = request.form.get("url", "").strip().rstrip("/")
                api_key = request.form.get("api_key", "").strip()
                saved_url = str(current.get("url") or "").strip().rstrip("/")
                if not api_key and current.get("api_key") and url != saved_url:
                    # The stored key belongs to the stored address. Sent
                    # to a new address it would hand that server the key.
                    flash("The address changed, so enter the SoulSync API key again.", "error")
                    return redirect(url_for("soulsync_settings"))
                store.settings["soulsync"] = {
                    "url": url,
                    "api_key": api_key or current.get("api_key", ""),
                }
                store.save_settings()
                if action == "test":
                    try:
                        test_result = service.test_soulsync()
                        flash(f"Connected. SoulSync answered with {test_result['watchlist_artists']} watchlist artists.", "ok")
                    except Exception as err:
                        flash(f"Connection test failed: {err}", "error")
                else:
                    flash("SoulSync connection saved.", "ok")
            current = store.settings.get("soulsync") or {}
        return render_template(
            "soulsync.html",
            current=current,
            has_key=bool(current.get("api_key")),
            connected=bool(current.get("url") and current.get("api_key")),
            status=service.status(),
            local_key_once=session.pop("local_api_key_once", None),
        )

    @app.route("/settings/hear", methods=["GET", "POST"])
    @login_required
    def hear_settings():
        # The Hear folder setting is owned by this UI (SoulSync's
        # settings write only the answering toggle, through
        # /local/hear/config). The storage readout rides along, per
        # the design: folder and storage-used are shown together.
        if request.method == "POST":
            action = request.form.get("action", "")
            if action == "move":
                try:
                    service.set_hear_data_dir(
                        request.form.get("hear_data_dir", ""))
                    flash("Hear store moved. Fingerprints now live in "
                          f"{service.hear_status()['data_dir']}.", "ok")
                except Exception as err:  # noqa: BLE001 - shown, not hidden
                    flash(f"Move failed ({err}). The store is still "
                          "serving from the old folder.", "error")
            elif action == "answering":
                store.settings["hear_answering"] = \
                    request.form.get("hear_answering") == "on"
                store.save_settings()
                service.sync_relay_client()
                flash("Hear answering is now "
                      f"{'ON' if store.settings['hear_answering'] else 'OFF'}.",
                      "ok")
            return redirect(url_for("hear_settings"))
        return render_template(
            "hear.html",
            # hear_activity is hear_status plus the live feed, so
            # the page's first paint already shows recent events;
            # the poll then keeps it current without a reload.
            hear=service.hear_activity(),
            hear_data_dir_setting=store.settings.get("hear_data_dir") or "",
            default_dir=str(store.dir),
        )

    @app.route("/pools", methods=["GET", "POST"])
    @login_required
    def pools():
        if request.method == "POST":
            name = request.form.get("name", "").strip()
            url = request.form.get("url", "").strip().rstrip("/")
            api_key = request.form.get("api_key", "").strip()
            role = request.form.get("role", "node")
            pool_id = request.form.get("pool_id", "").strip()
            if role not in ("node", "admin"):
                role = "node"
            if pool_id:
                # Labelled manual fallback: replace an existing pool's key
                # (and URL if supplied), reset its token lifecycle, and
                # immediately attempt the §3A.4 exchange.
                existing = next(
                    (p for p in store.settings.get("pools") or [] if p.get("id") == pool_id),
                    None,
                )
                if existing is None:
                    flash("That pool no longer exists.", "error")
                elif url and not api_key and existing.get("api_key") \
                        and url != str(existing.get("url") or "").strip().rstrip("/"):
                    # The stored key was issued for the stored pool URL.
                    flash("The pool URL changed, so enter the pool key again.", "error")
                else:
                    try:
                        result = service.receive_pool_key(
                            url or str(existing.get("url") or ""),
                            api_key or str(existing.get("api_key") or ""),
                            pool_name=name or str(existing.get("name") or "Pool"),
                            pool_id=pool_id,
                        )
                        existing["role"] = role
                        store.save_settings()
                        flash(
                            f"Pool key saved for '{existing.get('name')}'. Exchange: {result['exchange_status']}.",
                            "ok",
                        )
                    except ValueError as err:
                        flash(str(err), "error")
            elif not name or not url:
                flash("A pool needs at least a name and a URL.", "error")
            elif (url_error := _pool_url_error(url)) is not None:
                flash(url_error, "error")
            else:
                pool_id = secrets.token_hex(4)
                store.settings.setdefault("pools", []).append({
                    "id": pool_id, "name": name, "url": url,
                    "api_key": api_key, "role": role, "enabled": True,
                })
                store.save_settings()
                flash(f"Pool '{name}' added.", "ok")
            return redirect(url_for("pools"))
        return render_template("pools.html", pools=service.status()["pools"])

    def _pool_url_error(url: str) -> str | None:
        try:
            check_pool_url(url, allow_insecure=service.allow_insecure_pools)
        except ValueError as err:
            return str(err)
        return None

    @app.post("/pools/<pool_id>/toggle")
    @login_required
    def pool_toggle(pool_id: str):
        for pool in store.settings.get("pools") or []:
            if pool.get("id") == pool_id:
                pool["enabled"] = not pool.get("enabled", True)
        store.save_settings()
        return redirect(url_for("pools"))

    @app.post("/pools/<pool_id>/delete")
    @login_required
    def pool_delete(pool_id: str):
        store.settings["pools"] = [p for p in store.settings.get("pools") or [] if p.get("id") != pool_id]
        (store.state.get("pool_auth") or {}).pop(pool_id, None)
        store.save_settings()
        store.save_state()
        return redirect(url_for("pools"))

    @app.get("/enrichment")
    @login_required
    def enrichment():
        # §13 step 9's view: the merged record for one lookup —
        # what this node knows about an artist, album or track,
        # and how it knows it (verdicts, gap classification,
        # support as the §9 bucket). The page itself writes
        # nothing and promotes nothing (a GET form on purpose);
        # what a lookup does is the form's scope: "ask" runs
        # the querier's normal ask paths (cache-first; answers
        # may be admitted and verification scheduled, as with
        # any ask), "local" is a pure read of what the node
        # already holds. Asking is never the default: a bare
        # /enrichment?q=... link (a cross-site top-level
        # navigation carries the session — SameSite=Lax) must
        # not set a relay fan-out in motion, so a missing or
        # unrecognized scope means local; ask happens only
        # when the operator picks it in the form.
        #
        # The template context is built HERE, stripped: the
        # service returns the FULL result (unprojected records
        # with origins, batches and exact counts, the own key
        # string, the whole querier status) because the
        # presenter needs it — and none of it crosses into the
        # context. What crosses is the presenter's views plus
        # a fixed set of lookup facts: ok/error, asked_network,
        # unresolved, and the presenter-shaped backlog pair
        # the tiles render (both counters as presence only —
        # admissions land in the unverified queue unverdicted,
        # and asks force-recheck stale verdicts away, so any
        # finer rendering hands back, by subtraction, counts
        # correlated with other nodes' claims). (The
        # cache-size counters stay out entirely, for the same
        # subtraction reason, with no tile's job to keep.) §9
        # binds this page:
        # no exact count, origin key, batch id or report count
        # reaches the template, by construction, not by the
        # template's restraint.
        kind = request.args.get("kind") or "artist"
        if kind not in ("artist", "album", "track"):
            kind = "artist"
        mode = request.args.get("mode") or "text"
        if mode not in ("exact", "text"):
            mode = "text"
        scope = request.args.get("scope")
        if scope not in ("ask", "local"):
            scope = "local"
        query = (request.args.get("q") or "").strip()
        page = None
        views: list[dict[str, Any]] = []
        if query:
            result = service.meta_enrichment({
                "kind": kind, "mode": mode, "query": query,
                "network": scope == "ask"})
            if result.get("ok"):
                views = [
                    enrichment_view.record_view(
                        record, own_key=result.get("own_key"))
                    for record in result["records"]]
                page = {
                    "ok": True,
                    "asked_network":
                        bool(result.get("asked_network")),
                    "unresolved":
                        list(result.get("unresolved") or []),
                    # The backlog pair, presenter-shaped:
                    # both counters cross as presence only
                    # ("none" / "some") — admissions land in
                    # the unverified queue unverdicted, and
                    # admissions DO move the stale count
                    # (forced re-checks on ask, prune
                    # evictions), so no count or bucket of
                    # either is safe from subtraction.
                    "backlog": enrichment_view.backlog_view(
                        (result.get("querier") or {}).get(
                            "verification"))
                    if result.get("querier") else None,
                }
            else:
                page = {"ok": False, "error": result.get("error")}
        return render_template(
            "enrichment.html",
            store_exists=service.meta_store_exists(),
            kind=kind, mode=mode, scope=scope, query=query,
            result=page, views=views)

    @app.get("/preview")
    @login_required
    def preview():
        # A snapshot of the LAST completed run, never a fresh computation:
        # computing here blocked the page on a full library read plus
        # MusicBrainz lookups and raced any report job already running.
        saved = service.store.state.get("previews") or {}
        by_id = {p["id"]: p for p in service.pools()}
        previews: dict[str, Any] = {}
        for pid, payload in saved.items():
            pool = by_id.get(pid) or {}
            # Bookkeeping keys the run stored beside the payload are not part
            # of what gets POSTed: the page promises the exact payload.
            previews[str(pool.get("name") or pid)] = {
                k: v for k, v in payload.items() if k not in ("computed_at", "sent_at")
            }
        pretty = {name: json.dumps(payload, indent=2) for name, payload in previews.items()}
        return render_template(
            "preview.html", previews=pretty,
            diagnostics=service.store.state.get("last_diagnostics"),
            error=None, dry_run=service.dry_run,
            report_job=service.report_job(),
        )

    return app
