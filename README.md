# Kataru

**Your books and webnovels, read aloud in natural voices, with every word highlighted as it's spoken.**

Kataru (語る — *to narrate*) is a free app for Android, Windows, Mac and Linux. Add a book, a webnovel, an article or a PDF, press play, and follow along as it reads to you. You can keep listening with the screen off.

## Get it

1. Open the [**latest release**](../../releases/latest) and download the file for your device:
   - **Android:** `…android-arm64.apk`
   - **Windows:** `…x64-setup.exe`
   - **Mac:** `…aarch64.dmg` (Apple chip) or `…x64.dmg` (Intel)
   - **Linux:** `…amd64.AppImage`
2. Open it. Kataru asks for a free code from Fish Audio, the company whose voices it uses. The app walks you through getting it. It takes about a minute, and there's nothing else to set up.

Your device may warn you the first time, because Kataru isn't paid into the app stores' signing programs:

- **Android:** allow installing from your browser or Files app.
- **Windows:** More info → Run anyway.
- **Mac:** System Settings → Privacy & Security → Open Anyway.

## What it does

- Reads EPUB books, PDFs, Word files, text and web articles, and printed pages you photograph. You can also paste text or drop in webnovel links.
- Connects to webnovel sources, LNReader plugin repositories, and OPDS catalogs with 1-tap listening, live chapter streaming, and offline pre-voicing.
- Highlights each word as it's spoken. Tap any word to jump there.
- Lets you pick from hundreds of natural voices, at any speed from 0.25× to 4×, with smart auto-rewind and fade-out sleep timer.
- Keeps reading with the screen off. Next and back on the lock screen move by paragraph.
- Works offline once a book or batch of chapters has been voiced, and can save any book as an MP3.
- Has thousands of free classic books from Project Gutenberg and Standard Ebooks, plus LibriVox audiobooks read by people.
- Five reading surfaces (Daylight, Warm Paper, Rhine Sage, Rhine Dusk, OLED Black), `⌘K` command palette, highlights and notes, collections, listening stats, an Up next queue, pronunciation fixes and soundscapes.
- With an optional AI key: Ask the book, Character Voices, listening in another language, and two-host conversations.

Your books, progress and code stay on your device. Kataru only uses Fish Audio's free voices, so it never costs you anything.

## For developers

Kataru is built with [Tauri 2](https://tauri.app): a Rust core (storage, importers, extensions, Fish Audio client, word alignment) with a web interface. Android uses a native Media3 player so reading continues in the background.

```bash
pnpm install
pnpm tauri dev                                   # desktop
pnpm tauri android build --apk --target aarch64  # Android
cd src-tauri && cargo test                       # tests
```

Releases are built by GitHub Actions (`.github/workflows/release.yml`) when a `v*` tag is pushed.

MIT licence. Voices by [Fish Audio](https://fish.audio). Books from [Project Gutenberg](https://www.gutenberg.org). Not affiliated with ElevenLabs or Fish Audio.
