# PyroPrev Field — installation app

Web app (PWA) for the guided field installation of a PyroPrev network:
navigation to every planned device, pairing (QR + Bluetooth LE), GPS
averaging, device configuration and link tests against the plan. It works
offline once added to the home screen (Chrome on Android).

* `field_app/` — the app (HTML + JavaScript, no build step). The same folder
  ships inside PyroPrev Monitor (`pyroprev_monitor/field_app`).
* `.github/workflows/pages.yml` — publishes `field_app/` on GitHub Pages
  (HTTPS) on every push to `main`.

Use: export the field package from PyroPrev Monitor (Network planner ▸
Export ▸ Field package, `.pyrofield`), open the app, ☰ ▸ Open a field
package. Details: `docs/INSTALACION_CAMPO.md` of the Monitor project.

When the app changes, bump `VERSION` in `field_app/sw.js` so the phones that
have it installed pick up the new version.
