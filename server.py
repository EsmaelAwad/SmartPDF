"""PDF Insights - tiny local server (stdlib only). Run via PDFInsights.pyw or run.bat."""
import hashlib
import http.server
import json
import mimetypes
import os
import re
import shutil
import socketserver
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
DATA = os.path.join(ROOT, "data")
DB_PATH = os.path.join(DATA, "insights.db")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/javascript", ".js")

SCHEMA = """
create table if not exists courses(id text primary key, path text unique, name text, opened_at real, last_book text);
create table if not exists books(id text primary key, course_id text, name text, path text, size int,
  num_pages int, outline text, sizes text, last_page int default 1, last_off real default 0);
create table if not exists disabled(book_id text, key text, primary key(book_id, key));
create table if not exists pages(book_id text, page int, secs real default 0, read_at real, primary key(book_id, page));
create table if not exists daily(day text, book_id text, secs real default 0, primary key(day, book_id));
create table if not exists anns(id integer primary key autoincrement, book_id text, page int, color text,
  rects text, text text, note text, created real);
create table if not exists settings(k text primary key, v text);
"""

lock = threading.RLock()
db = None


def init_db():
    global db
    os.makedirs(DATA, exist_ok=True)
    db = sqlite3.connect(DB_PATH, check_same_thread=False)
    db.row_factory = sqlite3.Row
    db.execute("pragma journal_mode=wal")
    db.executescript(SCHEMA)
    try:
        db.execute("alter table courses add column plan_hash text")
    except sqlite3.OperationalError:
        pass  # column already exists
    db.commit()


def natural_key(s):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


def book_id(name, size):
    return hashlib.sha1(f"{name}|{size}".encode("utf-8")).hexdigest()[:12]


def run_dialog(kind, initial=None):
    """Native picker in a child process (tkinter dislikes non-main threads)."""
    code = (
        "import sys,tkinter as tk\nfrom tkinter import filedialog as fd\n"
        "r=tk.Tk();r.withdraw();r.attributes('-topmost',True)\n"
        "i=sys.argv[2] or None\n"
        "p=fd.askdirectory(title='Open course (folder of PDFs)',initialdir=i,mustexist=True) if sys.argv[1]=='folder' "
        "else fd.askopenfilename(title='Select reading plan',initialdir=i,filetypes=[('Reading plan','*.json *.txt'),('All','*.*')])\n"
        "sys.stdout.buffer.write((p or '').encode('utf-8'))"
    )
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    out = subprocess.run([sys.executable, "-c", code, kind, initial or ""], capture_output=True, creationflags=flags)
    if out.returncode != 0 and b"tkinter" in out.stderr.lower():
        raise ValueError("NO_DIALOG")  # the UI falls back to asking for a path
    return out.stdout.decode("utf-8", "replace").strip()


# ---------------------------------------------------------------- API
def get_settings():
    return {r["k"]: json.loads(r["v"]) for r in db.execute("select k,v from settings")}


def api_state(_):
    with lock:
        courses = [dict(r) for r in db.execute("select id,path,name,last_book from courses order by opened_at desc limit 12")]
        return {"settings": get_settings(), "courses": [c for c in courses if os.path.isdir(c["path"])]}


def api_pick(body):
    kind = body.get("kind", "folder")
    initial = body.get("initial")
    with lock:
        if not initial:
            r = db.execute("select path from courses order by opened_at desc limit 1").fetchone()
            initial = os.path.dirname(r["path"]) if r else None
    return {"path": run_dialog(kind, initial)}


def api_read_text(body):
    path = body.get("path", "")
    if not path.lower().endswith((".txt", ".json")) or not os.path.isfile(path):
        raise ValueError("Not a reading plan file")
    with open(path, "rb") as f:
        raw = f.read(200_000)
    return {"text": raw.decode("utf-8-sig", "replace")}


def api_open_course(body):
    path = os.path.abspath(body["path"])
    if not os.path.isdir(path):
        raise ValueError("Folder not found")
    found = []
    for dirpath, _dirs, files in os.walk(path):
        for fn in files:
            if fn.lower().endswith(".pdf"):
                found.append(os.path.join(dirpath, fn))
    found.sort(key=lambda p: natural_key(os.path.relpath(p, path)))
    if not found:
        raise ValueError("No PDF files found in that folder")
    cid = hashlib.sha1(path.lower().encode("utf-8")).hexdigest()[:12]
    with lock:
        db.execute(
            "insert into courses(id,path,name,opened_at) values(?,?,?,?) "
            "on conflict(id) do update set opened_at=excluded.opened_at",
            (cid, path, os.path.basename(path) or path, time.time()),
        )
        for p in found:
            size = os.path.getsize(p)
            name = os.path.basename(p)
            bid = book_id(name, size)
            db.execute(
                "insert into books(id,course_id,name,path,size) values(?,?,?,?,?) "
                "on conflict(id) do update set course_id=excluded.course_id, path=excluded.path",
                (bid, cid, name, p, size),
            )
        db.commit()
        return course_data(cid, [book_id(os.path.basename(p), os.path.getsize(p)) for p in found])


def read_plan(folder):
    """reading-plan.json in the course folder, if any: (parsed plan, content hash, error)."""
    p = os.path.join(folder, "reading-plan.json")
    if not os.path.isfile(p):
        return None, None, None
    with open(p, "rb") as f:
        raw = f.read(500_000)
    h = hashlib.sha1(raw).hexdigest()[:12]
    try:
        return json.loads(raw.decode("utf-8-sig")), h, None
    except ValueError as e:
        return None, h, f"reading-plan.json is not valid JSON: {e}"


def course_data(cid, order):
    c = dict(db.execute("select id,path,name,last_book,plan_hash from courses where id=?", (cid,)).fetchone())
    plan, plan_hash, plan_error = read_plan(c["path"])
    books = []
    for bid in order:
        r = db.execute("select * from books where id=?", (bid,)).fetchone()
        books.append({
            "id": bid,
            "file": r["name"],
            "path": r["path"],
            "size": r["size"],
            "numPages": r["num_pages"],
            "outline": json.loads(r["outline"]) if r["outline"] else None,
            "sizes": json.loads(r["sizes"]) if r["sizes"] else None,
            "lastPage": r["last_page"],
            "lastOff": r["last_off"],
            "disabled": [x["key"] for x in db.execute("select key from disabled where book_id=?", (bid,))],
            "pages": {str(x["page"]): [x["secs"], x["read_at"] or 0]
                      for x in db.execute("select page,secs,read_at from pages where book_id=?", (bid,))},
            "daily": {x["day"]: x["secs"] for x in db.execute("select day,secs from daily where book_id=?", (bid,))},
            "anns": [{"id": x["id"], "page": x["page"], "color": x["color"], "rects": json.loads(x["rects"]),
                      "text": x["text"], "note": x["note"], "created": x["created"]}
                     for x in db.execute("select * from anns where book_id=? order by page,id", (bid,))],
        })
    return {"course": c, "books": books, "plan": plan, "planHash": plan_hash, "planError": plan_error}


def api_plan_applied(b):
    with lock:
        db.execute("update courses set plan_hash=? where id=?", (b["hash"], b["course"]))
        db.commit()
    return {}


def api_outline(b):
    with lock:
        db.execute("update books set num_pages=?, outline=? where id=?", (b["numPages"], json.dumps(b["outline"]), b["book"]))
        db.commit()
    return {}


def api_sizes(b):
    with lock:
        db.execute("update books set sizes=? where id=?", (json.dumps(b["sizes"]), b["book"]))
        db.commit()
    return {}


def api_disabled(b):
    with lock:
        db.execute("delete from disabled where book_id=?", (b["book"],))
        db.executemany("insert or ignore into disabled(book_id,key) values(?,?)", [(b["book"], k) for k in b["keys"]])
        db.commit()
    return {}


def api_tick(b):
    with lock:
        for p, s in b["pages"].items():
            db.execute(
                "insert into pages(book_id,page,secs) values(?,?,?) "
                "on conflict(book_id,page) do update set secs=secs+excluded.secs", (b["book"], int(p), float(s)))
        db.execute(
            "insert into daily(day,book_id,secs) values(?,?,?) on conflict(day,book_id) do update set secs=secs+excluded.secs",
            (b["day"], b["book"], float(sum(b["pages"].values()))))
        db.commit()
    return {}


def api_read(b):
    at = b.get("at", time.time()) if b.get("read", True) else None
    with lock:
        for p in b["pages"]:
            db.execute(
                "insert into pages(book_id,page,read_at) values(?,?,?) "
                "on conflict(book_id,page) do update set read_at=excluded.read_at", (b["book"], int(p), at))
        db.commit()
    return {}


def api_pos(b):
    with lock:
        db.execute("update books set last_page=?, last_off=? where id=?", (b["page"], b["off"], b["book"]))
        if b.get("course"):
            db.execute("update courses set last_book=? where id=?", (b["book"], b["course"]))
        db.commit()
    return {}


def api_ann(b):
    with lock:
        if b.get("id"):
            db.execute("update anns set color=?, note=? where id=?", (b["color"], b["note"], b["id"]))
            aid = b["id"]
        else:
            cur = db.execute(
                "insert into anns(book_id,page,color,rects,text,note,created) values(?,?,?,?,?,?,?)",
                (b["book"], b["page"], b["color"], json.dumps(b["rects"]), b.get("text", ""), b.get("note", ""), b.get("created") or time.time()))
            aid = cur.lastrowid
        db.commit()
    return {"id": aid}


def api_ann_delete(b):
    with lock:
        db.execute("delete from anns where id=?", (b["id"],))
        db.commit()
    return {}


def api_reset(b):
    """Clear reading progress (read marks, time) - keeps tracking choices and notes."""
    with lock:
        if b.get("book"):
            ids = [b["book"]]
        else:
            ids = [r["id"] for r in db.execute("select id from books where course_id=?", (b["course"],))]
        for bid in ids:
            db.execute("delete from pages where book_id=?", (bid,))
            db.execute("delete from daily where book_id=?", (bid,))
            db.execute("update books set last_page=1,last_off=0 where id=?", (bid,))
        db.commit()
    return {"ids": ids}


def api_settings(b):
    with lock:
        for k, v in b.items():
            db.execute("insert into settings(k,v) values(?,?) on conflict(k) do update set v=excluded.v", (k, json.dumps(v)))
        db.commit()
    return {}


ROUTES = {
    "/api/state": api_state, "/api/pick": api_pick, "/api/read-text": api_read_text, "/api/course/open": api_open_course,
    "/api/outline": api_outline, "/api/sizes": api_sizes, "/api/disabled": api_disabled, "/api/tick": api_tick,
    "/api/read": api_read, "/api/pos": api_pos, "/api/ann": api_ann, "/api/ann/delete": api_ann_delete,
    "/api/settings": api_settings, "/api/reset": api_reset, "/api/plan-applied": api_plan_applied,
}


# ---------------------------------------------------------------- HTTP
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PDFInsights"

    def log_message(self, *a):
        pass

    def _host_ok(self):
        return self.headers.get("Host", "").split(":")[0] in ("127.0.0.1", "localhost")

    def _send(self, code, body=b"", ctype="application/json", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj).encode("utf-8"), extra={"Cache-Control": "no-store"})

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionError, TimeoutError):
            self.close_connection = True

    def do_GET(self):
        if not self._host_ok():
            return self._send(403)
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/pdf/"):
            return self.serve_pdf(path[5:])
        if path == "/api/state":
            return self._json(api_state({}))
        if path == "/":
            path = "/index.html"
        full = os.path.normpath(os.path.join(STATIC, path.lstrip("/")))
        if not full.startswith(STATIC) or not os.path.isfile(full):
            return self._send(404)
        with open(full, "rb") as f:
            data = f.read()
        cache = "max-age=86400" if "/vendor/" in path else "no-cache"
        self._send(200, data, mimetypes.guess_type(full)[0] or "application/octet-stream", {"Cache-Control": cache})

    do_HEAD = do_GET

    def do_POST(self):
        if not self._host_ok() or self.headers.get("X-PDFI") != "1":
            return self._send(403)
        fn = ROUTES.get(urllib.parse.urlparse(self.path).path)
        if not fn:
            return self._send(404)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}")
            self._json(fn(body))
        except Exception as e:  # report to UI instead of crashing the thread
            self._json({"error": str(e)}, 400)

    def serve_pdf(self, bid):
        with lock:
            r = db.execute("select path from books where id=?", (bid,)).fetchone()
        if not r or not os.path.isfile(r["path"]):
            return self._send(404)
        size = os.path.getsize(r["path"])
        start, end, code = 0, size - 1, 200
        m = re.match(r"bytes=(\d*)-(\d*)", self.headers.get("Range", ""))
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            else:
                start = max(0, size - int(m.group(2)))
            end = min(end, size - 1)
            code = 206
        length = end - start + 1
        self.send_response(code)
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(r["path"], "rb") as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(1 << 20, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def find_browser():
    """A Chromium-based browser (Edge, Chrome, Chromium, Brave) so the app can open in its own window."""
    env = os.environ.get("PDFINSIGHTS_BROWSER")
    if env and shutil.which(env):
        return shutil.which(env)
    if sys.platform == "win32":
        pf = [os.environ.get(k) for k in ("ProgramFiles(x86)", "ProgramFiles", "LocalAppData")]
        rels = [r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe",
                r"BraveSoftware\Brave-Browser\Application\brave.exe"]
        cands = [os.path.join(b, r) for r in rels for b in pf if b]
    elif sys.platform == "darwin":
        names = ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]
        cands = [f"/Applications/{n}.app/Contents/MacOS/{n}" for n in names]
        cands += [os.path.expanduser(f"~/Applications/{n}.app/Contents/MacOS/{n}") for n in names]
    else:
        cands = [shutil.which(n) for n in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
                                           "microsoft-edge", "microsoft-edge-stable", "brave-browser")]
    return next((c for c in cands if c and os.path.isfile(c)), None)


def profile_dir():
    """Separate browser profile so the window runs as its own process (and we can tell when it closes)."""
    if sys.platform == "win32":
        base = os.environ.get("LocalAppData") or os.path.expanduser("~")
    elif sys.platform == "darwin":
        base = os.path.expanduser("~/Library/Application Support")
    else:
        base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(base, "PDFInsights", "profile")


def alive(port):
    import urllib.request
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/state", timeout=1.5) as r:
            return r.status == 200
    except Exception:
        return False


def launch_window(exe, url):
    return subprocess.Popen([
        exe, f"--app={url}", f"--user-data-dir={profile_dir()}", "--no-first-run", "--no-default-browser-check",
        "--start-maximized", "--disable-features=Translate",
    ])


def main():
    os.makedirs(DATA, exist_ok=True)
    port_file = os.path.join(DATA, "port")
    exe = find_browser()
    try:  # single instance: reuse a running server, just open another window
        with open(port_file) as f:
            port = int(f.read().strip())
        if exe and alive(port):
            launch_window(exe, f"http://127.0.0.1:{port}/")
            return
    except (OSError, ValueError):
        pass
    init_db()
    srv = Server(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    url = f"http://127.0.0.1:{port}/"
    with open(port_file, "w") as f:
        f.write(str(port))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        if not exe:
            webbrowser.open(url)
            if sys.stdout:
                print(f"No Chromium-based browser found, opened your default browser instead.\nPDF Insights is running at {url}  (Ctrl+C to stop)")
            while True:
                time.sleep(3600)
        launch_window(exe, url).wait()  # the dedicated profile keeps this process alive while the window is open
    except KeyboardInterrupt:
        pass
    finally:
        try:
            os.remove(port_file)
        except OSError:
            pass


if __name__ == "__main__":
    main()
