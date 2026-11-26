# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Pemisahan pemilihan stream berdasarkan mode (`audio` vs `video`) melalui `pickBestStream` di `tgcloud/lib/ytaudio.js`: mode video mengambil format progresif MP4 (`api.sendVideo` dengan `supports_streaming`), sedangkan mode audio memprioritaskan `adaptiveFormats`.
- Pembaruan alur deteksi link di `tgcloud/handlers/message.js` agar menampilkan tombol pilihan format (`🎵 Audio` / `🎬 Video (MP4)`) serta pembaruan teks `/start` dan `/help`.
- Penambahan retry ringan pada `fetchPlayerData` (maks 2 putaran dengan jeda 600 ms), pesan info kegagalan, serta tombol inline `🔄 Coba Lagi` saat terjadi kegagalan sementara.
- Pemusatan pelaporan error ke fungsi `reportError` di `tgcloud/lib/ytaudio.js` untuk dipakai bersama oleh handler pesan dan callback query.
- Modularisasi konfigurasi admin ke berkas terpisah `tgcloud/lib/config.js`.
- Pengecualian berkas riset `KONEKS.pdf` dari pelacakan Git dan penambahan `*.pdf` ke `.gitignore`.
- Perombakan konfigurasi YouTube Innertube client ke versi native aplikasi (`ANDROID 21.26.364`, `IOS 21.26.4`, `WEB_EMBEDDED`) lengkap dengan User-Agent mobile resmi untuk mencegah blokir reload dan HTTP 400.
- Penambahan fallback format media progresif (`itag 18` AAC audio) pada fungsi pemilihan stream `pickBestAudio`.
- Pembaruan pengujian `/testip` agar melaporkan ketersediaan stream audio murni maupun format progresif.

### Fixed
- Perbaikan runtime error `res.arrayBuffer is not a function` pada `downloadAudioBytes` dengan mengiterasi chunk biner dari stream `res.body` via async iterator sesuai arsitektur V8 isolate TGCloud SDK.

### Added
- Handler baru `tgcloud/handlers/callback_query.js` untuk memproses pilihan tombol inline (`dl:audio:<videoId>` dan `dl:video:<videoId>`).
- Demuxer MP4 pure-JS (`extractAacFromMp4`) di `tgcloud/lib/ytaudio.js` untuk mengekstrak audio `.aac` murni dari stream progresif MP4 tanpa `ffmpeg` (dengan fallback ke `.m4a`).
- Fitur inspeksi log admin interaktif: `/errors [n]` untuk audit error runtime dan `/history [n]` untuk riwayat unduhan dengan pemecahan pesan otomatis (*auto-chunking* batas 4.096 karakter Telegram).
- Dukungan argumen dinamis pada router perintah `tgcloud/handlers/message.js` (`parseCommandAndArgs`).
- Fungsi utilitas format waktu WIB (`formatWibDate`) dan format ukuran berkas (`formatBytes`) di `tgcloud/lib/ytaudio.js`.
- Template konfigurasi `.env.example` untuk publik.
- Inisialisasi awal proyek Telegram Serverless Bot (`@tgcloud/cli`) untuk YT Audio Downloader.
- Router pesan `tgcloud/handlers/message.js` untuk penanganan perintah `/start`, `/help`, `/testip`, `/stats`, dan pengenalan URL YouTube otomatis.
- Core downloader library `tgcloud/lib/ytaudio.js` dengan integrasi YouTube Innertube API, fallback multi-client (`WEB`, `ANDROID`, `IOS`), pemilihan stream audio kualitas tertinggi, dan pengiriman via `api.sendAudio`.
- Skema database SQLite `tgcloud/schema.js` mencakup tabel `downloads` dan `error_logs`.
- Konfigurasi `tgcloud.jsonc`, `package.json`, dan `.gitignore`.
- Dokumentasi referensi SDK `docs/tgcloud-sdk.md`.
