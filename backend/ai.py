"""
AI analyst: plain-language summaries and answers for ANY time window.

The model never touches the database. It receives a JSON evidence pack built
from the same window queries the dashboard uses, answers from that alone, and
every number in its answer is checked against the evidence afterwards.
Without a Gemini key (or without internet) a deterministic summary written
from the same evidence is returned instead, so the demo never goes blank.

Key: set GEMINI_API_KEY (and optionally GEMINI_MODEL) in the environment or
in platform/.env.
"""
import json
import os
import re
from pathlib import Path

import queries as Q

ENV = Path(__file__).resolve().parent.parent / ".env"
if ENV.exists():
    # utf-8-sig: Notepad may save the file with an invisible BOM at the start
    for line in ENV.read_text(encoding="utf-8-sig").splitlines():
        if "=" in line and not line.strip().startswith("#"):
            k, v = line.split("=", 1)
            if v.strip().strip('"').strip("'"):
                os.environ[k.strip()] = v.strip().strip('"').strip("'")

MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.8-flash")

RULES = """You are a traffic analyst writing for a traffic police officer.
Rules:
1. Use ONLY the JSON evidence. Never invent numbers, causes or places.
2. Quote times as mm:ss of video time (and clock time when given).
3. Risk events are risk flags, never accidents or collisions.
4. Say "left carriageway" (traffic moving away from the camera), "right
   carriageway" (traffic coming towards it) and "bus bay".
5. If the window is under a minute, say the figures are short-window.
6. If speeds are null the camera is not calibrated: say speed is unavailable.
7. Compare with the whole video when `whole` is present.
8. No markdown headings. Plain sentences.
9. Write "two-wheelers and three-wheelers" (or "two-wheeler/three-wheeler"); never write
   "two- or three-wheelers".
10. Never mention the place or city; call it "the site" or use the location name given."""


def fmt_t(t):
    t = int(round(t or 0))
    return f"{t // 60:02d}:{t % 60:02d}"


def evidence(con, run, t0, t1):
    s = Q.summary(con, run["id"], t0, t1)
    whole = None
    if t0 > 0 or t1 < (run["analysed_sec"] or 0):
        whole = Q.summary(con, run["id"], 0, run["analysed_sec"] or 0)
    ev = Q.events(con, run["id"], t0, t1)
    crit = [e for e in ev if e["severity"] != "SPEEDING"][:8]
    st = Q.stops(con, run["id"], t0, t1)
    an = [a for a in Q.anomalies(con, run["id"]) if t0 <= a["t"] <= t1][:6]
    return {
        "location": run.get("location"),
        "window": {"from": fmt_t(t0), "to": fmt_t(t1), "seconds": round(t1 - t0),
                   "clock_from": Q.clock(run, t0), "clock_to": Q.clock(run, t1)},
        "status": run["status"],
        "zones": {z: dict(d, queue_max_at=fmt_t(d["queue_max_at"])) for z, d in s["zones"].items()},
        "overall": s["overall"],
        "whole": whole["overall"] if whole else None,
        "notable_events": [{"t": fmt_t(e["t"]), "severity": e["severity"], "vehicle": e["cls"],
                            "near": e["other_cls"], "speed_kmph": e["speed"], "gap_m": e["gap_m"],
                            "zone": e["zone"]} for e in crit],
        "longest_stops": [{"vehicle": x["cls"], "zone": x["zone"], "from": fmt_t(x["start_t"]),
                           "seconds": x["duration"], "kind": x["kind"]}
                          for x in sorted(st, key=lambda x: -x["duration"])[:5]],
        "anomalies": [{"t": fmt_t(a["t"]), "zone": a["zone"], "metric": a["metric"], "value": a["value"],
                       "expected": a["expected"]} for a in an],
    }


def _numbers(text):
    return {float(x.replace(",", "")) for x in re.findall(r"\d[\d,]*\.?\d*", text)}


def unmatched_figures(answer, ev):
    """Numbers in the answer that appear nowhere in the evidence (allowing
    rounding and percentages of shares)."""
    pool = set()
    for x in _numbers(json.dumps(ev)):
        pool |= {x, round(x), round(x, 1), round(x * 100), round(x * 100, 1)}
    out = []
    for n in _numbers(answer):
        if n in pool or n < 2 or any(abs(n - p) <= 0.051 * max(1, abs(p)) for p in pool if p):
            continue
        out.append(n)
    return out


LAST_ERROR = {"error": None}

# --- protecting the free quota -------------------------------------------------
# * answers are cached: the same chart + window is never asked twice;
# * automatic texts (the Overview brief, the per-minute live insights) are
#   written from the data WITHOUT Gemini unless GEMINI_AUTO=1, so only the
#   buttons a person presses use the quota;
# * after a "quota exceeded" (429) reply, Gemini is left alone until the wait
#   Google asks for has passed, instead of failing on every click.
_CACHE = {}
_COOLDOWN = {"until": 0.0}
AUTO = os.environ.get("GEMINI_AUTO", "0") == "1"


def _retry_after(msg):
    m = re.search(r"retry in ([0-9.]+)s", msg) or re.search(r"retryDelay['\"]?: ?['\"]?([0-9.]+)s", msg)
    return float(m.group(1)) if m else 60.0


def _call_gemini(prompt, cache_key=None):
    """Returns (text, None) or (None, reason). Never raises, never hangs for
    more than ~30 s, so an Explain button always gets an answer."""
    import time
    if cache_key is not None and cache_key in _CACHE:
        return _CACHE[cache_key], None
    key = os.environ.get("GEMINI_API_KEY")
    if not key:
        return None, "no GEMINI_API_KEY in .env"
    wait = _COOLDOWN["until"] - time.time()
    if wait > 0:
        return None, f"free quota used up; trying again in {int(wait) + 1} s"
    try:
        from google import genai
        from google.genai import types
    except ImportError:
        return None, "google-genai is not installed (pip install google-genai)"
    try:
        client = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=30000))
        resp = client.models.generate_content(model=MODEL, contents=prompt)
        LAST_ERROR["error"] = None
        text = (resp.text or "").strip()
        if not text:
            return None, "empty reply"
        if cache_key is not None:
            if len(_CACHE) > 500:
                _CACHE.clear()
            _CACHE[cache_key] = text
        return text, None
    except Exception as e:                       # offline, quota, bad key, bad model name
        msg = str(e)
        LAST_ERROR["error"] = f"{type(e).__name__}: {msg[:300]}"
        if "429" in msg or "RESOURCE_EXHAUSTED" in msg:
            secs = _retry_after(msg)
            _COOLDOWN["until"] = time.time() + secs
            daily = "PerDay" in msg or "per day" in msg.lower()
            return None, ("free daily quota used up (it resets daily)" if daily
                          else f"free quota used up; trying again in {int(secs)} s")
        if "API key not valid" in msg or "API_KEY_INVALID" in msg:
            return None, "the API key in .env is not valid"
        return None, type(e).__name__ + ": " + msg[:120]


def status():
    key = os.environ.get("GEMINI_API_KEY")
    try:
        import google.genai  # noqa: F401
        pkg = True
    except ImportError:
        pkg = False
    return {"key_found": bool(key), "key_preview": (key[:4] + "…" + key[-4:]) if key and len(key) > 8 else None,
            "package_installed": pkg, "model": MODEL, "last_error": LAST_ERROR["error"],
            "automatic_texts_use_gemini": AUTO, "cached_answers": len(_CACHE)}


def fallback_summary(ev):
    """A plain, deterministic summary from the evidence (no model)."""
    o, w, parts = ev["overall"], ev["whole"], []
    win = ev["window"]
    parts.append(f"From {win['from']} to {win['to']} at {ev['location']}, "
                 f"{o['vehicles_counted']} vehicles crossed the counting lines"
                 + (f" ({o['flow_per_hour']} per hour)" if o["flow_per_hour"] else "") + ".")
    for z, d in ev["zones"].items():
        name = {"carriageway_left": "left carriageway (away from the camera)",
                "carriageway_right": "right carriageway (towards the camera)",
                "bus_bay": "bus bay", "carriageway": "road"}.get(z, z.replace("_", " "))
        heavy = d["state_share"]["HEAVY"]
        parts.append(f"The {name} averaged {d['vehicles_avg']} vehicles with a longest queue of "
                     f"{d['queue_max']} at {d['queue_max_at']}"
                     + (f", heavy {round(heavy * 100)}% of the time" if heavy else "")
                     + (f", average speed {d['speed_avg']} km/h" if d["speed_avg"] is not None else "") + ".")
    inc = o["incidents"]
    if o["incidents_total"]:
        parts.append(f"There were {o['incidents_total']} risk flags: {inc['CRITICAL']} critical, "
                     f"{inc['HIGH RISK']} high risk and {inc['SPEEDING']} speeding.")
    if o["stops"]:
        parts.append(f"{o['stops']} vehicles stood still for 10 s or more (median {o['dwell_median']} s).")
    if w:
        parts.append(f"Over the whole video the flow was {w['flow_per_hour']} per hour, for comparison.")
    return " ".join(parts)


def summarize(con, run, t0, t1, focus=None, auto=False):
    ev = evidence(con, run, t0, t1)
    if auto and not AUTO:
        # automatic refresh: written from the data, keeps the quota for the buttons
        return {"text": fallback_summary(ev), "source": "data", "unmatched": [], "evidence": ev}
    prompt = (f"{RULES}\n\nWrite a 3-4 sentence summary of this window"
              + (f", focusing on {focus}" if focus else "")
              + ". Lead with the single most important finding.\n\nEVIDENCE:\n" + json.dumps(ev))
    text, err = _call_gemini(prompt, ("sum", run["id"], round(t0), round(t1), focus, run["status"] == "processing" and round(t1)))
    if text is None:
        return {"text": fallback_summary(ev), "source": "rule-based", "reason": err, "unmatched": [], "evidence": ev}
    return {"text": text, "source": MODEL, "unmatched": unmatched_figures(text, ev), "evidence": ev}


def ask(con, run, t0, t1, question):
    ev = evidence(con, run, t0, t1)
    prompt = (f"{RULES}\n\nAnswer the question in three short labelled parts: Finding, Evidence, Caveat.\n"
              f"QUESTION: {question}\n\nEVIDENCE:\n" + json.dumps(ev))
    text, err = _call_gemini(prompt, ("ask", run["id"], round(t0), round(t1), question.strip().lower()))
    if text is None:
        return {"text": "Summary from the data: " + fallback_summary(ev), "source": "rule-based", "reason": err,
                "unmatched": [], "evidence": ev}
    return {"text": text, "source": MODEL, "unmatched": unmatched_figures(text, ev), "evidence": ev}
