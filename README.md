# Home Assistant Lights

**Control your [Home Assistant](https://www.home-assistant.io/) lights by area from the GNOME top bar, with presence sensor status.**

- A bulb icon in the top bar opens a popup of your lights, grouped by Home Assistant **area**.
- Click a light to toggle it; dimmable lights get a brightness slider.
- Motion, occupancy and presence sensors show next to their area, with how long ago they last changed.
- A small status pill in the top bar briefly announces presence changes in an area (*Kitchen Presence* / *Kitchen Clear*) as they happen.
- Updates live over Home Assistant's WebSocket API, so changes made elsewhere show up straight away. Only the lights and presence sensors shown in the popup are subscribed to, not every entity in the house.

## Requirements

- GNOME Shell 50
- A Home Assistant instance (2022.4 or newer for live updates; older versions fall back to polling while the popup is open) reachable from your computer, and a long-lived access token

## Install

```bash
git clone https://github.com/manor7777/homeassistant-lights
cd homeassistant-lights
make install
gnome-extensions enable homeassistant-lights@manor7777.github.io
```

Log out and back in once: on Wayland, GNOME only discovers new extensions at login. For development, `make link` symlinks the checkout into your extensions folder instead.

## Setup

Open the extension's settings (`gnome-extensions prefs homeassistant-lights@manor7777.github.io`):

| Setting | |
|---|---|
| **Address** | An IP (`192.168.1.50`, port 8123 is assumed), a hostname, or a full URL. Plain IPs, single-word and `.local` names use `http`; other hostnames use `https`. |
| **Long-lived access token** | Home Assistant → your profile → Security → Long-lived access tokens. |
| **Test connection** | Checks the address and token and lists the areas Home Assistant knows about. |
| **Areas to show** | Comma separated; empty shows every area that has lights. |
| **Hide lights whose entity id contains** | Comma separated words, e.g. `nightlight,dnd`. |
| **Never show top bar status for these areas** | Areas whose presence changes should not pop up in the status pill. |
| **Columns** | 1–3 columns in the popup. |
| **Fallback refresh interval** | How often to poll while the popup is open, used only when the live WebSocket connection is down. |

Changes apply half a second after you stop typing. The token is stored in your user dconf settings, like any other GNOME setting.

## License

[MIT](LICENSE)
