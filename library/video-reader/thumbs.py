"""Small previews of the library's cover pictures (about 30 KB instead of 300 KB), so lists and grids load quickly.

Same secrets as read_videos.py. The log only shows counts.
"""
import base64, json, os, subprocess, sys, tempfile, urllib.parse, urllib.request

API = os.environ.get("LIBRARY_API", "").rstrip("/")
CODE = os.environ.get("LIBRARY_CODE", "")
STORAGE = API.split("/functions/")[0] + "/storage/v1/object/public/covers/"


def call(method, path, body=None):
    req = urllib.request.Request(API + path, method=method, headers={"x-space-code": CODE, "content-type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"{}")


def main():
    if not API or not CODE:
        print("LIBRARY_API / LIBRARY_CODE secrets are missing")
        return 1
    import time
    start, done = time.time(), 0
    # Batches of up to 150 until all are done (or 12 minutes are up).
    while time.time() - start < 720:
        todo = call("GET", "/thumbs/pending").get("items", [])
        if not todo:
            break
        done += batch(todo)
    print(f"{done} preview(s) made")
    return 0


def batch(todo):
    print(f"{len(todo)} cover(s) to shrink")
    if todo and subprocess.run(["which", "ffmpeg"], capture_output=True).returncode != 0:
        subprocess.run("sudo apt-get install -y -qq ffmpeg >/dev/null 2>&1", shell=True, check=False)
    done = 0
    for it in todo:
        try:
            with tempfile.TemporaryDirectory() as d:
                src, out = os.path.join(d, "in"), os.path.join(d, "out.jpg")
                with urllib.request.urlopen(STORAGE + urllib.parse.quote(it["cover"]), timeout=60) as r:
                    open(src, "wb").write(r.read())
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-frames:v", "1",
                                "-vf", "scale='min(480,iw)':-2", "-q:v", "6", out], check=False)
                if not os.path.exists(out) or os.path.getsize(out) > 280000:
                    call("POST", f"/items/{it['id']}/thumb", {"none": True})
                    continue
                call("POST", f"/items/{it['id']}/thumb", {"thumb": base64.b64encode(open(out, "rb").read()).decode()})
                done += 1
        except Exception as e:  # one broken picture must not stop the others
            print("a cover failed:", type(e).__name__)
    return done


if __name__ == "__main__":
    sys.exit(main())
