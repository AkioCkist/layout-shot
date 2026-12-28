# Akio Chrome Extension

A Chrome extension built to hold several tools in one place. The first tool takes screenshots by page element, like the built-in one in Firefox and Zen: press `Ctrl+Shift+S`, point at anything on the page, and click. The image goes to your clipboard, to a file, or both.

## Screenshot tool

- **Frozen frame.** The page is captured the moment you press the shortcut, so hover menus, tooltips and moving content stay selectable.
- **Picks what you see.** Transparent click-catchers, shaded overlays and hidden layers are looked through, so pointing at a video selects the video, not the player's wrapper.
- **Works on canvas apps.** Apps that draw their whole interface on a canvas, such as Flutter web apps, have no elements to pick. Akio Chrome Extension recognizes their cards, buttons, text and icons in the image instead.
- **Every layer within reach.** Scroll to step through the elements under the pointer, from the smallest one up to the whole visible page.
- **Full screen resolution.** Images are cropped from a lossless capture without resizing, at any display scale or page zoom.
- **Private.** Everything runs locally. The screenshot tool makes no network requests and only reads a page when you invoke it.

## Page saver

Right-click a page and choose **Lưu trang này thành một file HTML**, or use the button in the menu. The page is saved as one HTML file that shows what was on screen at that moment, and opens without a connection even if the site is gone.

- **Everything in one file.** Styles, images, fonts and frames are embedded, including frames from other sites.
- **Dynamic pages.** The current state is saved: loaded data, typed text, open dialogs, scroll positions and shadow DOM.
- **Canvas and WebGL.** Charts, maps and canvas apps are saved as pictures. Videos are saved as their current frame.
- **Scripts are kept but never run.** Running them again would contact the server and replace the saved content. A policy in the file also blocks all network requests.

What to know:

- Content the page has not loaded yet, such as posts further down a feed, is not in the file. Scroll to it first.
- A canvas the page is not allowed to read is photographed from the screen, so only its visible part is saved, and the page flashes briefly.
- Password and hidden fields are left empty, but the file still holds whatever your account shows, and scripts may contain session data. Think before sharing it.

## Facebook photo tool

Opens Facebook photos without the reactions and comments panel, so the photo gets the whole window. Click `«` next to the zoom buttons to bring the panel back and `»` to hide it again; your choice stays until the page is reloaded. The tool is on by default and can be turned off in the menu.

## Install

Akio Chrome Extension is not on the Chrome Web Store. It needs Chrome 127 or later.

1. Download or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the repository folder.
4. Pin the Akio Chrome Extension icon to the toolbar to reach the settings menu.

If the shortcut does nothing, another extension may already use it. Assign it at `chrome://extensions/shortcuts`.

## Usage

| Action | Result |
| --- | --- |
| `Ctrl+Shift+S` (`Cmd+Shift+S` on macOS) | Freeze the page and start selecting; press again to leave |
| Move the pointer | Highlight the element you see under it |
| Scroll up / down, or `↑` / `↓` | Widen / narrow the selection one layer at a time |
| Click, or `Enter` | Capture the highlighted element |
| Drag | Capture a free-form region |
| `Esc` | Cancel |

## Settings

Click the toolbar icon to open the menu. Tools are listed on the left, and each one has its own settings on the right. The interface is currently in Vietnamese.

| Setting | Label in the menu | Options |
| --- | --- | --- |
| Output | Khi chọn xong | Copy to clipboard (default), save to file, or both |
| File format | Định dạng file | PNG (default), JPEG or WebP |
| Quality | Chất lượng | 50–100%, for JPEG and WebP; WebP is lossless at 100% |
| Ask where to save | Hỏi nơi lưu mỗi lần | Opens a save dialog for every capture |
| Folder | Thư mục lưu | A folder inside Downloads, `Screenshots` by default |
| Backdrop darkness | Độ tối nền | 10–80% |
| Show hints | Hiện gợi ý thao tác | On or off |
| Page saver: ask where to save | Hỏi nơi lưu mỗi lần | Opens a save dialog for every page |
| Page saver: folder | Thư mục lưu | A folder inside Downloads, `Pages` by default |
| Facebook photo tool | Ẩn bình luận khi xem ảnh | On (default) or off |

Clipboard images are always PNG.

## Limitations

- Only the visible part of the page is captured. Elements taller than the window are cut off.
- Cross-origin iframes and SVGs are selected as a whole.
- In canvas apps, parts are recognized by how they look. Something without a visible edge, or inside a detailed picture, can be missed; drag to select it instead.
- Chrome blocks extensions on `chrome://` pages, the Chrome Web Store and the built-in PDF viewer.
- Chrome only lets extensions save inside the Downloads folder. Turn on "Ask where to save" to pick another location.
- A few sites forbid clipboard access through their `Permissions-Policy` header. Saving to a file still works there.
- Local `file://` pages need **Allow access to file URLs** on the extension's details page.

## Permissions

| Permission | Why it is needed |
| --- | --- |
| `activeTab`, `scripting` | Capture the current tab and show the selection overlay, only when you ask |
| `clipboardWrite` | Copy images |
| `downloads` | Save images and pages |
| `storage` | Remember your settings |
| `pageCapture`, access to all sites | Save a page with its frames, and fetch files it loads from other sites; only when you ask |
| `offscreen`, `contextMenus` | Put the saved page together, and add the right-click command |

The Facebook tool runs on every `facebook.com` page and does nothing outside the photo viewer.

## How it works

| File | Role |
| --- | --- |
| `background.js` | Handles the shortcut, captures the tab and saves files |
| `content.js` | Records the page layout, picks elements and draws the overlay |
| `pixels.js` | Recognizes cards, text and icons in interfaces drawn on a canvas |
| `page-save.js` | Runs the page saver, in the service worker |
| `page-snapshot.js` | Records the state of each frame of a page |
| `page-build.html`, `page-build.js` | Joins the record and the page's files into one HTML file |
| `page-files.js` | Fetches a file, shared by the two above |
| `facebook.js`, `facebook.css` | Hides the panel next to Facebook photos and adds the button |
| `popup.html`, `popup.js` | Settings menu |
| `settings.js` | Default settings, shared by the menu, the service worker and `facebook.js` |
| `clipboard.html`, `clipboard.js` | Copies images on `http://` pages, where the clipboard API is unavailable |

There is no build step and there are no dependencies. After editing a file, click the reload button on `chrome://extensions`.

## Author

Trần Ngọc Quân ([AkioCkist](https://github.com/AkioCkist))
