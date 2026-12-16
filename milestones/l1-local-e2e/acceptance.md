# Acceptance boundary and remaining course checklist

Original source: **AI-Builder-L1-Project-Brief.pdf**, OpenLabs, November 2026;
8 pages; SHA-256 `51fd9f2df07418eb3b4fef111a6d52566edab2c39fcb8550772c881fb63dd4f2`.
The copy was located in Downloads. Pages 1/5 section 1, 4/8 sections 7-9 were
read, and Chinese acceptance page 5 was rendered and inspected. The course PDF
itself is not redistributed in Git.

| Original requirement | Current actual evidence | Remaining acceptance |
| --- | --- | --- |
| One deployed xxx.vercel.app URL shows Excalidraw and VS Code button | Local whiteboard/button are implemented; previous baseline Vercel work is not this integrated milestone | Validate the integrated production URL |
| Click produces a usable editor within 30 seconds | Screenshot shows a real embedded editor; no reliable cold-start stopwatch evidence | Measure click-to-usable on a fresh board, including authentication |
| Editor moves and resizes like other elements | Screenshot shows a selected canvas element, not a motion/resize test | Drag and resize; preserve board state |
| Create hello.py and run python3 hello.py, producing hello | Manual success and screenshot: saved file, activation of existing venv, actual longer hello message | Correct fresh-terminal PATH, then run literal course print("hello") without manual activation |
| Long-running program starts and stops with Ctrl+C | Not confirmed | Start e.g. python3 -m http.server 9000, interrupt inside embedded terminal and confirm exit/port release |
| Refresh keeps element, usable editor and intact files | Not confirmed | Refresh, reopen, inspect file, run again; distinguish board persistence from cloud-file persistence |
| Deliver GitHub URL, Vercel URL and task/review record | Local commit/tag and this evidence package; prior task records remain outside this repo | Publish only when separately authorized; finish integrated Vercel acceptance and submission record |

The local core milestone deliberately does not label the entire course complete.
No drag/resize, Ctrl+C, refresh or production result is inferred from a screenshot
of a successful Python command. The user confirmation and inspected screenshots
support only the listed core steps.

Section 9 warns that preview URLs expire and must not be permanently stored in
board data; store the VS Code element identity and request a new session on open.
The course also notes Python can depend on VIRTUAL_ENV and ~/.profile. These are
follow-up checks, not reasons to reinstall or weaken password authentication.

MCP in the product, multi-user collaboration and a new login system are outside
course scope. Keep the already verified authentication mechanism during the
remaining tests. Raw credentials and valid preview URLs must never enter Git.
