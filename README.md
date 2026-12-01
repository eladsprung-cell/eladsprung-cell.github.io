# שירונוש – Jam invitation page

GitHub Pages site for the Shironush Android app.

- `jam/?c=123456` – invitation page; opens the app directly (Android App Link) or shows the code.
- `.well-known/assetlinks.json` – proves to Android that this site belongs to the app `com.elad.shironush`.
- `.nojekyll` – needed so GitHub Pages publishes the `.well-known` folder.

## `app/` – שירונוש לאייפון (אפליקציית אתר)
Static web app (no build step) using the same Firebase project and security rules as the Android app.
- `app.js` – UI, player (Media Session for the lock screen), queue, likes, playlists, listening stats
- `logic.js` – same search ranking / covers / Hebrew years as the Android app
- `config.js` – Firebase **web** app settings (not secret)
- `sw.js`, `manifest.webmanifest`, `icons/` – "Add to Home Screen" support
