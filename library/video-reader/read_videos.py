"""Video reader for the Library: takes stills from new Instagram videos and writes down what is said in them
(open-source Whisper, on GitHub's free runners), then hands both to the server, which lets Claude analyse the post again.

Needs the repository secrets LIBRARY_API (the server address, ending in /functions/v1/api) and LIBRARY_CODE (the space code).
This repository is public, so the log only shows counts, never ids, titles or text.
"""
import base64, json, os, subprocess, sys, tempfile, urllib.request

API = os.environ.get("LIBRARY_API", "").rstrip("/")
CODE = os.environ.get("LIBRARY_CODE", "")
MAX_FRAMES = 16


def call(method, path, body=None, raw=False):
    req = urllib.request.Request(API + path, method=method, headers={"x-space-code": CODE, "content-type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            return r.read() if raw else json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def stills(video, workdir):
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video],
                               capture_output=True, text=True).stdout.strip() or 0)
    if dur <= 0:
        return []
    n = max(4, min(MAX_FRAMES, round(dur / 2.5)))
    out = []
    for j in range(n):
        f = os.path.join(workdir, f"f{j}.jpg")
        t = min(dur - 0.05, (j + 0.5) * dur / n)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{t:.2f}", "-i", video, "-frames:v", "1",
                        "-vf", "scale='if(gt(iw,ih),768,-2)':'if(gt(iw,ih),-2,768)'", "-q:v", "5", f], check=False)
        if os.path.exists(f):
            out.append(base64.b64encode(open(f, "rb").read()).decode())
    return out


_model = None


def speech(video, workdir):
    global _model
    # The sound as 16 kHz mono floats, decoded by ffmpeg (faster-whisper's own decoder breaks with newer PyAV).
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], capture_output=True).stdout
    if len(pcm) < 16000 * 4:
        return None  # no sound track
    import numpy as np
    audio = np.frombuffer(pcm, dtype=np.float32)
    if _model is None:
        from faster_whisper import WhisperModel
        _model = WhisperModel(os.environ.get("WHISPER_MODEL", "small"), device="cpu", compute_type="int8")
    # vad_filter skips music-only parts, so songs don't turn into invented words.
    segments, _ = _model.transcribe(audio, vad_filter=True, beam_size=5)
    text = " ".join(s.text.strip() for s in segments).strip()
    return text[:20000] if len(text) > 3 else None


def main():
    if not API or not CODE:
        print("LIBRARY_API / LIBRARY_CODE secrets are missing")
        return 1
    pending = (call("GET", "/videos/pending") or {}).get("items", [])
    print(f"{len(pending)} post(s) to read")
    done = 0
    for pid in pending:
        try:
            data = call("GET", f"/items/{pid}/video", raw=True)
            if not data:
                call("POST", f"/items/{pid}/frames", {"none": True})
                continue
            with tempfile.TemporaryDirectory() as d:
                v = os.path.join(d, "v.mp4")
                open(v, "wb").write(data)
                frames = stills(v, d)
                if not frames:
                    call("POST", f"/items/{pid}/frames", {"none": True})
                    continue
                try:
                    said = speech(v, d)
                except Exception:  # the stills still help; the trace only names library files
                    import traceback
                    print("speech failed:\n" + "".join(traceback.format_exc().splitlines(True)[-12:]))
                    said = None
                call("POST", f"/items/{pid}/frames", {"frames": frames, "transcript": said})
                done += 1
                print(f"read a video: {len(frames)} stills, {'speech' if said else 'no speech'}")
        except Exception as e:  # one broken post must not stop the others
            print("a post failed:", type(e).__name__)
    print(f"{done} video(s) read")
    return 0


if __name__ == "__main__":
    sys.exit(main())
