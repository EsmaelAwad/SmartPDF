# SmartPDF

A lightweight PDF reader for **courses** (a folder of PDFs) that tracks what you actually read: time per book, pages read, pages left, chapters finished, and only for the chapters **you** chose to read.

It reads like the PDF viewer in your browser, with an analytics tab on top and a table of contents where you can hide the parts you don't care about. No account, no cloud, nothing to install except Python. Everything stays on your machine.

![Course insights](docs/screenshots/01-insights-course.png)

## Features

- **Reader that feels like a browser PDF viewer.** Smooth scrolling, zoom, text selection, highlights and notes. A collapsible contents tree, and a header that only appears when you move the mouse to the top edge.
- **Courses.** Open a folder of PDFs; the app indexes every book's table of contents.
- **Choose what to read.** Right-click any chapter, then **Disable tracking**. It disappears from the contents and its pages collapse into a thin "not tracked" strip. Turn on **View hidden items** (eye icon) to bring anything back.
- **Reading plan file.** Drop a `reading-plan.json` next to your PDFs and the whole course is configured automatically, with everything not listed hidden. See [Reading plan](#reading-plan).
- **Automatic progress.** A page counts as read when you reach the end of it and have spent a few seconds on it. A small "Done reading page N?" prompt confirms it, and it auto-confirms. Finished chapters get a check mark.
- **Honest time tracking.** Time only counts while the window is visible and focused and you've been active recently. Minimize it or switch to another app and the clock stops.
- **PDF Insights tab.** Time spent, last 7 days, pace, estimated time left, pages read and left, chapters done, a 30-day chart, plus a per-book and a per-chapter breakdown.
- **Notes you can navigate.** Highlight text in four colours, add notes, then jump straight back to them from the Notes panel (with a one-click **Back** to where you were). Sort by page or by date. Undo with Ctrl+Z.
- **Reset when you need it.** Reset progress for one PDF or the whole course from a right-click.

| | |
|---|---|
| ![Reader](docs/screenshots/03-reader.png) | ![Notes](docs/screenshots/04-notes.png) |
| **Reader.** Contents with progress, highlights, page jump. | **Notes.** Jump to the exact spot, then press **Back**. |
| ![Hidden chapters](docs/screenshots/05-hidden-chapters.png) | ![Book insights](docs/screenshots/02-insights-book.png) |
| **Hidden chapters** collapse into a strip you can reveal. | **Per-book insights** with a chapter table. |

![Open menu](docs/screenshots/06-menu.png)

## Requirements

- **Python 3.9 or newer.** The app uses only the standard library, so there is nothing to `pip install`.
- A **Chromium-based browser** (Microsoft Edge, Google Chrome, Chromium or Brave). SmartPDF opens it in its own app-style window. Without one, it falls back to your default browser in a normal tab.
- *Optional:* **tkinter**, for the native "choose folder" dialog. If it's missing, the app asks you to paste the folder path instead.

> Developed and tested on **Windows 11 with Edge**. The macOS and Linux launch paths (browser detection, profile folder) are implemented but have had less testing. Please open an issue if something doesn't work.

## Install and run

First get the code:

```bash
git clone https://github.com/EsmaelAwad/SmartPDF.git
cd SmartPDF
```

### Windows

1. Install [Python](https://www.python.org/downloads/) (tick **Add python.exe to PATH**). Edge is already on Windows.
2. Double-click **`run.bat`**, or from a terminal:

   ```powershell
   python server.py
   ```

   `run.bat` starts the app without leaving a console window open.

### macOS

```bash
brew install python python-tk      # python-tk gives you the folder picker
brew install --cask google-chrome  # or Microsoft Edge / Brave / Chromium
chmod +x run.sh
./run.sh                           # or: python3 server.py
```

### Linux

```bash
# Debian / Ubuntu
sudo apt install python3 python3-tk chromium

# Fedora
sudo dnf install python3 python3-tkinter chromium

# Arch
sudo pacman -S python tk chromium

chmod +x run.sh
./run.sh                           # or: python3 server.py
```

> **Snap Chromium** can't write to the profile folder SmartPDF uses. Install Chromium or Chrome from your distro's package or the official `.deb`/`.rpm` instead, or point to another browser with `PDFINSIGHTS_BROWSER=/path/to/browser`.

### Choosing the browser

SmartPDF looks for Edge, Chrome, Chromium and Brave in the usual places. To force one:

```bash
PDFINSIGHTS_BROWSER=brave-browser ./run.sh          # Linux / macOS
$env:PDFINSIGHTS_BROWSER="C:\path\to\browser.exe"; python server.py   # Windows (PowerShell)
```

The app stops when you close its window. Running it a second time just opens another window on the same session.

## Using it

1. **Open ▸ Open course…** and pick a folder that contains PDFs. Subfolders are included. Your PDFs are never copied or modified.
2. Pick a book from the side panel and read. Click a chapter in **Contents** to jump to it.
3. Decide what to read: right-click a chapter for **Disable tracking** (or use a [reading plan](#reading-plan)).
4. Open the **PDF Insights** tab (top centre) for the numbers.

### Right-click menus

| Where | Options |
|---|---|
| A chapter in Contents | Disable / Enable tracking, Mark as read / unread |
| A book in the side panel | Reset progress for this PDF, or for the whole course |
| The course name | Reset progress for the whole course |
| A highlight in the page | Edit note, Remove highlight |

### Keyboard shortcuts

| Keys | Action |
|---|---|
| `Ctrl` + `B` | Show / hide the side panel |
| `Ctrl` + `+` / `-` / `0` | Zoom in / out / fit width (also `Ctrl` + mouse wheel) |
| `Ctrl` + `G` | Go to page |
| `Alt` + `1` / `2` | PDF / PDF Insights |
| `Alt` + `←` | Back to where you were before jumping to a note or chapter |
| `Ctrl` + `Z` | Undo the last highlight |
| `Esc` | Close menus and popups |

### How tracking works

- A page is marked read when its bottom 5% scrolls into view **and** you've spent at least 5 seconds on it. A "Done reading page N?" prompt appears and confirms itself after 7 seconds, or you can answer **Not yet**.
- Time counts only while the window is visible, focused, and you've scrolled, clicked or typed within the last 3 minutes.
- All three numbers (5 seconds, 7 seconds, 3 minutes) can be changed in **Open ▸ Settings**.
- Hidden chapters are never counted, so "pages left" and the chapter totals only reflect what you chose to read.

## Reading plan

Put a file called **`reading-plan.json`** directly in the course folder, the folder you pick in **Open course…** (the PDFs can be in subfolders). When you open the course, SmartPDF reads it and **hides every table-of-contents entry that is not listed**. It is re-applied whenever the file's content changes. Manual changes you make in between are kept.

```json
{
  "version": 1,
  "books": [
    {
      "book": "1. Networking for Systems Administrators",
      "read": ["Chapter 0: The Problem", "Chapter 1: Network Layers", "Chapter 3: IPv4"]
    },
    { "book": "2. Architecture Patterns with Python", "read": "all" },
    { "book": "8. Large Scale Machine Learning with Python", "read": [] }
  ]
}
```

| Field | Meaning |
|---|---|
| `book` | The **start of the PDF's file name** (case-insensitive). It must match exactly one PDF in the course. |
| `read` | `"all"` tracks the whole book. `[]` marks it as reference only (nothing tracked). A list of titles tracks only those. |
| titles | Written **exactly as shown in the PDF's table of contents** (case and extra spaces don't matter). They can be at any depth. A chapter inside a "Part" keeps its Part visible. Everything else is hidden. |

Other keys (for example `"note"`) are ignored, so you can leave comments for yourself. A starter file is in [`examples/reading-plan.example.json`](examples/reading-plan.example.json).

If a title doesn't match, SmartPDF opens a "loaded with warnings" dialog listing exactly which ones, so typos are easy to spot. The table of contents shown in the app is the one to copy from.

**Importing a plan manually:** **Open ▸ Import reading plan…** accepts a `.json` plan, shows a preview, and asks before applying. It also accepts a simple `.txt` list (`1. Book name: Ch 1 (Title), Ch 2 (Title)`), matching titles approximately.

## Your data

- Progress, notes and settings live in a local SQLite file at `data/insights.db` inside the app folder. It is ignored by git.
- The app listens on `127.0.0.1` only, on a random free port, and API requests require a custom header, so other websites can't talk to it.
- The browser window uses its own profile folder (`%LOCALAPPDATA%\PDFInsights` on Windows, `~/Library/Application Support/PDFInsights` on macOS, `~/.local/share/PDFInsights` on Linux), separate from your normal browsing.
- To start fresh, close the app and delete the `data/` folder. Or use the reset options in the right-click menus.

## How it works

```
server.py            stdlib HTTP server + SQLite; serves PDFs (with range requests), saves progress, opens the window
static/index.html    the shell and icon sprite
static/app.js        reader, tracking, notes, insights UI
static/model.js      table-of-contents model, page ownership, progress stats, reading-plan matching
static/app.css       the design system
static/vendor/       pdf.js (Apache-2.0)
run.bat / run.sh     launchers
examples/            a sample reading plan
docs/screenshots/    the images above
```

- **Table of contents:** read from each PDF's bookmarks with pdf.js, cached in the database. Every page belongs to the last bookmark that starts at or before it, which is how chapters get their page counts and how hiding a chapter hides its pages. Links go exactly where the PDF's own bookmarks point, like in a browser. If a PDF's bookmarks are broken, that's what you get.
- **PDFs without bookmarks** are treated as one big section.
- **Rendering:** only pages near the viewport are drawn, so large books stay light.

## Credits

Rendering is by [pdf.js](https://github.com/mozilla/pdf.js) from Mozilla, bundled unmodified under the Apache License 2.0 (see [`static/vendor/pdfjs-LICENSE.txt`](static/vendor/pdfjs-LICENSE.txt)).
