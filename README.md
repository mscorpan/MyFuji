# MyFuji

Presets for Fujifilm X-H2 (C1–C7): edit on a PC or Android tablet, preview on a reference photo, write to the camera over USB.

- **Android (tablet/phone):** install `MyFuji.apk` from [Releases](../../releases/latest). The app checks for updates on start and offers to install new versions.
- **PC (Chrome / Edge):** open the GitHub Pages site and choose *Install app* in the address bar. Updates arrive automatically.

Camera: connect by USB-C, set *Connection setting → USB RAW CONV./BACKUP RESTORE*.

Camera protocol code is from [FilmKit](https://github.com/eggricesoy/filmkit) (MIT, see `web/LICENSE-FilmKit`).

Every push to `main` builds the web app and a signed APK (GitHub Actions) and publishes release `v<build number>`.
