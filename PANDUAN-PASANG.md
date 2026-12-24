# Panduan Pasang Lengkap HanziCraft v2.1 (Android + GitHub Pages + Firebase + Google Drive)

Repositori target: `travelersteivat-ops/Trv`  
URL live: `https://travelersteivat-ops.github.io/Trv/`  
Proyek Firebase: `HanziFlashcard` (`hanziflashcard-6c3a3`)

## 1. File di Dalam Paket (`hanzicraft-trv-lengkap-v2.1.zip`)
Ekstrak ZIP ini, lalu upload **semua file** berikut langsung ke folder utama (**root**) repositori `travelersteivat-ops/Trv` (timpa file lama jika sudah ada):
- `index.html` — aplikasi utama v14.12.01.F lengkap (manifest statis, ikon PNG, registrasi `sw.js` v2.1, `<script src="./firebase-sync.js" defer></script>`)
- `firebase-sync.js` — modul sinkron v2.1 (Firebase Firestore **20 bucket** `chunk_00..chunk_19` + `meta/sync` real-time dengan config `hanziflashcard-6c3a3` **sudah tertanam otomatis** + migrasi otomatis dari bucket lama `b00..b19`/`bucket_0..19` + tab **Google Drive**)
- `sw.js` — Service Worker aman v2.1 (Network-First untuk HTML/JS/JSON, tidak pernah cache `sw.js`, Firebase, Google Auth, Drive, Translate, maupun Gemini API)
- `manifest.json` — manifest PWA siap PWABuilder (`id: /Trv/`, `start_url: ./`, `scope: ./`, ikon `any` & `maskable`)
- `icon-192.png`, `icon-512.png`, `icon-maskable-192.png`, `icon-maskable-512.png`, `apple-touch-icon.png` — ikon lengkap agar tidak ada 404
- `firestore.rules` — aturan keamanan Firestore per akun (`users/{uid}/**`)
- `PANDUAN-PASANG.md` — panduan ini

## 2. Pengaturan Firebase Console (`hanziflashcard-6c3a3`)
1. **Authentication → Sign-in method**: pastikan **Email/Password** aktif.
2. **Authentication → Settings → Authorized domains**: pastikan `travelersteivat-ops.github.io` ada di daftar.
3. **Firestore Database → Rules**: tempel seluruh isi `firestore.rules`, lalu klik **Publish**.
4. **App Check**: jangan set Firestore ke **Enforced** tanpa provider reCAPTCHA (jika aktif tanpa token provider, HP & tablet akan otomatis ditolak membaca/menulis).

*(Catatan: `firebaseConfig` proyek `hanziflashcard-6c3a3` sudah tertanam di dalam `firebase-sync.js` v2.1, jadi tidak wajib copy-paste manual di tiap perangkat!)*

## 3. Cara Pakai di Tablet (Sumber Data) & HP (POCO F7)
1. Tunggu 1–2 menit setelah commit di GitHub Pages agar file terbaru aktif.
2. Jika pernah membuka/install versi lama, hapus cache situs atau buka tab baru `https://travelersteivat-ops.github.io/Trv/` lalu segarkan 1–2× agar `sw.js` v2.1 aktif.
3. Ketuk ikon **Awan (Sync)** di pojok kanan atas header (atau tab **Data → Sinkron Lintas Perangkat**).
4. **Daftar / Masuk** memakai **Email & password yang sama** di Tablet maupun HP.
5. Di **Tablet** (yang menyimpan kosakata terbaru): tekan **Push Semua (20 Bucket)**.
6. Di **HP (POCO F7)**: login dengan email yang sama, lalu tekan **Pull & Gabung** (setelah itu sinkron otomatis real-time + otomatis cek ulang saat kembali membuka aplikasi!).
   - Jika sebelumnya pernah push dengan format bucket lama (`b00..b19` atau `bucket_0..19`), `firebase-sync.js` v2.1 otomatis mendeteksi dan memigrasikannya saat Pull pertama kali.

## 4. Cara Pakai Sinkron Google Drive
Buka ikon **Awan → tab Google Drive**:
- **Mode Cepat (Tanpa Setup)**: tekan **Unduh JSON ke Drive** / **Impor & Gabung JSON** — di Android langsung membuka file picker Google Drive tanpa perlu Google Cloud Console.
- **Mode API Langsung (Opsional)**: isi **Google OAuth Web Client ID** (Authorized JS Origin: `https://travelersteivat-ops.github.io`, scope `drive.file`) untuk simpan/gabung langsung ke `hanzicraft-sync.json`.

## 5. Build APK via PWABuilder (Langsung dari Android)
Setelah semua file di-upload ke `travelersteivat-ops/Trv` dan live di `https://travelersteivat-ops.github.io/Trv/`:
1. Buka `https://www.pwabuilder.com/` dan masukkan `https://travelersteivat-ops.github.io/Trv/`.
2. Manifest statis `./manifest.json`, `sw.js` v2.1, dan semua ikon PNG (`192`, `512`, `maskable`, `apple-touch-icon`) akan terbaca otomatis.
3. Unduh paket Android (APK/AAB).

## 6. Cek Cepat Jika Data Tablet → HP Belum Muncul
Tekan tombol **Diagnostik** di dalam jendela **Awan (Sync)**:
- **UID berbeda?** Pastikan kedua perangkat memakai email login yang sama persis.
- **`permission-denied`?** Pastikan `firestore.rules` sudah di-Publish.
- **App Check error?** Pastikan Enforcement Firestore belum aktif.
- **Lihat baris `Bucket Firestore`:** akan langsung menampilkan jumlah `chunk v2` (dan apakah ada bucket lama yang terdeteksi).
