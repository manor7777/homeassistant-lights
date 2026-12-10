import GObject from 'gi://GObject';
import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import Soup from 'gi://Soup?version=3.0';

import {HAClient, normalizeUrl} from './lib/ha.js';

const MOTION_CLASSES = ['motion', 'occupancy', 'presence'];
// Settings that change which Home Assistant / which entities we talk to: these need the
// websocket reconnected and the layout reloaded. Other keys are read live where used.
const RECONNECT_KEYS = ['url', 'token', 'areas', 'exclude'];
const SETTINGS_DEBOUNCE_MS = 500;

// Timestamps come as ISO strings from REST and as unix seconds (float) from the websocket.
function toUnix(v) {
    if (typeof v === 'number') return v;
    if (!v) return null;
    const dt = GLib.DateTime.new_from_iso8601(v, null);
    if (!dt) return null;
    return dt.to_unix_usec ? dt.to_unix_usec() / 1e6 : dt.to_unix();
}

function relTime(v) {
    const t = toUnix(v);
    if (t === null) return '';
    const s = Math.max(0, Math.floor(GLib.DateTime.new_now_utc().to_unix() - t));
    const f = (n, u) => `${n} ${u}${n === 1 ? '' : 's'} ago`;
    if (s < 60) return f(s, 'second');
    if (s < 3600) return f(Math.floor(s / 60), 'minute');
    if (s < 86400) return f(Math.floor(s / 3600), 'hour');
    return f(Math.floor(s / 86400), 'day');
}

const nowMs = () => GLib.get_monotonic_time() / 1000;

class LightRow {
    constructor(ctl, entityId, iconDir) {
        this._ctl = ctl;
        this.entityId = entityId;
        this._holdUntil = 0;
        this._timer = 0;
        this._silent = false;
        this._dragging = false;
        this._latest = null;
        this._lastChanged = null;
        this._sensorChanged = null;
        this._hasSlider = false;
        this._iconDir = iconDir;
        this._reapplyId = 0;
        this._lastState = null;
        this._lastSensors = [];

        this.actor = new St.BoxLayout({style_class: 'ha-row', x_expand: true, y_align: Clutter.ActorAlign.CENTER});

        this._bulb = new St.Icon({
            gicon: Gio.icon_new_for_string(`${iconDir}/bulb-symbolic.svg`),
            icon_size: 20, style_class: 'ha-bulb',
        });
        this._btn = new St.Button({
            style_class: 'ha-icon-btn', child: this._bulb, can_focus: true,
            y_align: Clutter.ActorAlign.CENTER, track_hover: true,
        });
        this._btn.connect('clicked', () => this._toggle());
        this.actor.add_child(this._btn);

        this._mid = new St.BoxLayout({vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._name = new St.Label({style_class: 'ha-name', text: entityId});
        this._sub = new St.Label({style_class: 'ha-sub', text: ''});
        this._mid.add_child(this._name);
        this._mid.add_child(this._sub);
        this.actor.add_child(this._mid);

        this._chip = new St.BoxLayout({style_class: 'ha-chip', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._chip.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(`${iconDir}/motion-symbolic.svg`), icon_size: 14,
        }));
        this._chipLabel = new St.Label({style_class: 'ha-chip-label', y_align: Clutter.ActorAlign.CENTER});
        this._chip.add_child(this._chipLabel);
        this.actor.add_child(this._chip);
    }

    _ensureSlider() {
        if (this._hasSlider) return;
        this._hasSlider = true;
        this._slider = new Slider(0);
        this._slider.add_style_class_name('ha-slider');
        this._slider.x_expand = true;
        this._slider.connect('notify::value', () => {
            if (!this._silent) this._queue(this._slider.value);
        });
        this._slider.connect('drag-begin', () => { this._dragging = true; });
        this._slider.connect('drag-end', () => {
            this._dragging = false;
            this._flush();
        });
        this._mid.add_child(this._slider);
    }

    _send(frac) {
        this._holdUntil = nowMs() + 1500;
        if (frac <= 0.005) {
            this._setOn(false);
            this._ctl.call('turn_off', {entity_id: this.entityId});
        } else {
            this._setOn(true);
            this._ctl.call('turn_on', {entity_id: this.entityId, brightness_pct: Math.max(1, Math.round(frac * 100))});
        }
    }

    _queue(v) {
        this._latest = v;
        this._holdUntil = nowMs() + 1500;
        this._setOn(v > 0.005);
        if (this._timer) return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._timer = 0;
            if (this._latest !== null) { const v2 = this._latest; this._latest = null; this._send(v2); }
            return GLib.SOURCE_REMOVE;
        });
    }

    _flush() {
        if (this._timer) { GLib.source_remove(this._timer); this._timer = 0; }
        if (this._latest !== null) { const v = this._latest; this._latest = null; this._send(v); }
    }

    _toggle() {
        this._holdUntil = nowMs() + 1500;
        const turnOn = !this._on;
        this._setOn(turnOn);
        if (this._hasSlider) {
            this._silent = true;
            this._slider.value = turnOn ? (this._lastFrac || 1) : 0;
            this._silent = false;
        }
        this._ctl.call('toggle', {entity_id: this.entityId});
    }

    _setOn(on) {
        this._on = on;
        if (on) this._bulb.add_style_class_name('on'); else this._bulb.remove_style_class_name('on');
    }

    // While the user is interacting (or just did), live updates must not fight the
    // optimistic UI. Remember the latest state and apply it once the hold expires,
    // otherwise a final update that arrived during the hold would never be shown.
    _reapplyLater() {
        if (this._reapplyId) return;
        const wait = Math.max(250, Math.ceil(this._holdUntil - nowMs()));
        this._reapplyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            this._reapplyId = 0;
            if (this._lastState) this.update(this._lastState, this._lastSensors);
            return GLib.SOURCE_REMOVE;
        });
    }

    update(st, sensors) {
        this._lastState = st;
        this._lastSensors = sensors;
        const a = st.attributes ?? {};
        this._name.text = a.friendly_name ?? this.entityId;
        this._lastChanged = st.last_changed;
        const unavailable = st.state === 'unavailable';
        this.actor.opacity = unavailable ? 110 : 255;
        this._btn.reactive = !unavailable;

        const modes = a.supported_color_modes ?? [];
        if (modes.some(m => m !== 'onoff' && m !== 'unknown')) this._ensureSlider();

        if (nowMs() >= this._holdUntil && !this._dragging && !this._timer) {
            const on = st.state === 'on';
            this._setOn(on);
            const frac = on ? (a.brightness ?? 255) / 255 : 0;
            if (on) this._lastFrac = frac;
            if (this._hasSlider) {
                this._silent = true;
                this._slider.value = frac;
                this._silent = false;
            }
        } else {
            this._reapplyLater();
        }
        // presence chip
        if (sensors.length) {
            const active = sensors.some(s => s.state === 'on');
            const times = sensors.map(s => toUnix(s.last_changed)).filter(t => t !== null);
            this._sensorChanged = times.length ? Math.max(...times) : null;
            this._chip.visible = true;
            if (active) this._chip.add_style_class_name('active'); else this._chip.remove_style_class_name('active');
        } else {
            this._chip.visible = false;
            this._sensorChanged = null;
        }
        this.tick();
    }

    tick() {
        this._sub.text = relTime(this._lastChanged);
        this._chipLabel.text = relTime(this._sensorChanged);
    }

    destroy() {
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = 0;
        if (this._reapplyId) GLib.source_remove(this._reapplyId);
        this._reapplyId = 0;
        this.actor.destroy();
    }
}

const HAIndicator = GObject.registerClass(
class HAIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Home Assistant Lights', false);
        this._ext = ext;
        this._settings = ext.getSettings();
        this._client = new HAClient();
        this._iconDir = `${ext.path}/icons`;
        this._rows = new Map();
        this._layout = null;
        this._states = null;      // entity_id -> state, from REST (and the websocket)
        this._signature = '';
        this._busy = false;
        this._destroyed = false;
        this._tickId = 0;
        this._ticks = 0;

        this._panelIcon = new St.Icon({
            gicon: Gio.icon_new_for_string(`${this._iconDir}/bulb-symbolic.svg`),
            style_class: 'system-status-icon',
        });
        this._panelBox = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER});
        this._panelBox.add_child(this._panelIcon);
        this._pill = new St.Label({style_class: 'ha-pill', visible: false, y_align: Clutter.ActorAlign.CENTER});
        this._panelBox.add_child(this._pill);
        this.add_child(this._panelBox);
        this._sensorArea = new Map();   // sensor entity -> area name
        this._sensorOn = new Map();     // sensor entity -> bool
        this._areaActive = new Map();   // area name -> bool
        this._ws = null;
        this._wsConnecting = false;
        this._wsCancel = null;
        this._wsGen = 0;          // bumped by _closeWs; callbacks from older connections are ignored
        this._wsRetry = 0;
        this._wsAuthed = false;
        this._wsLive = false;     // subscribed: rows and presence update without polling
        this._wsMsgId = 0;
        this._wsSubId = 0;
        this._wsSubKey = null;
        this._pillTimer = 0;
        this._cfgGen = 0;         // bumped when connection settings change; stale refreshes are discarded
        this._queuedRefresh = null;
        this._settingsTimer = 0;
        this._changedKeys = new Set();
        this._callRefreshId = 0;

        this._buildPopup();

        // prefs.js binds entry rows directly, so this fires on every keystroke: debounce it.
        this._settingsId = this._settings.connect('changed', (_s, key) => {
            this._changedKeys.add(key);
            if (this._settingsTimer) GLib.source_remove(this._settingsTimer);
            this._settingsTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTINGS_DEBOUNCE_MS, () => {
                this._settingsTimer = 0;
                const keys = this._changedKeys;
                this._changedKeys = new Set();
                this._applySettings(keys);
                return GLib.SOURCE_REMOVE;
            });
        });
        this._refresh(true);
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._refresh(true);
                this._startTick();
            } else {
                this._stopTick();
            }
        });
    }

    _applySettings(keys) {
        if (RECONNECT_KEYS.some(k => keys.has(k))) {
            this._cfgGen++;
            this._closeWs();
            this._layout = null;
            this._refresh(true);
        } else if (keys.has('columns') && this._states) {
            this._render(this._states);
        }
        // poll-seconds and pill-exclude are read where they are used.
    }

    _buildPopup() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        item.add_style_class_name('ha-item');
        this._root = new St.BoxLayout({vertical: true, style_class: 'ha-popup', x_expand: true});
        item.add_child(this._root);
        this.menu.addMenuItem(item);

        const header = new St.BoxLayout({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        header.add_child(new St.Label({text: 'Home Assistant', style_class: 'ha-title', x_expand: true,
            y_align: Clutter.ActorAlign.CENTER}));
        this._refreshBtn = new St.Button({
            style_class: 'ha-hbtn', can_focus: true,
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 16}),
        });
        this._refreshBtn.connect('clicked', () => this._refresh(true));
        const prefsBtn = new St.Button({
            style_class: 'ha-hbtn', can_focus: true,
            child: new St.Icon({icon_name: 'emblem-system-symbolic', icon_size: 16}),
        });
        prefsBtn.connect('clicked', () => { this.menu.close(); this._ext.openPreferences(); });
        header.add_child(this._refreshBtn);
        header.add_child(new St.Widget({width: 6}));
        header.add_child(prefsBtn);
        this._root.add_child(header);

        this._banner = new St.BoxLayout({style_class: 'ha-banner', visible: false, x_expand: true});
        this._banner.add_child(new St.Icon({icon_name: 'dialog-warning-symbolic', icon_size: 20,
            style_class: 'ha-banner-icon', y_align: Clutter.ActorAlign.CENTER}));
        this._bannerText = new St.Label({style_class: 'ha-banner-text', x_expand: true,
            y_align: Clutter.ActorAlign.CENTER});
        this._bannerText.clutter_text.line_wrap = true;
        this._bannerText.clutter_text.ellipsize = 0;
        this._banner.add_child(this._bannerText);
        this._bannerBtn = new St.Button({style_class: 'ha-banner-btn', label: 'Retry', can_focus: true,
            y_align: Clutter.ActorAlign.CENTER});
        this._bannerBtn.connect('clicked', () => {
            if (this._needsSetup) { this.menu.close(); this._ext.openPreferences(); } else this._refresh(true);
        });
        this._banner.add_child(this._bannerBtn);
        this._root.add_child(this._banner);

        this._content = new St.BoxLayout({x_expand: true, style_class: 'ha-content'});
        this._content.spacing = 16;
        this._root.add_child(this._content);
    }

    _setError(msg, setup = false) {
        this._needsSetup = setup;
        if (msg) {
            this._banner.visible = true;
            this._bannerText.text = msg;
            this._bannerBtn.label = setup ? 'Open settings' : 'Retry';
            this._content.opacity = 120;
            this._panelIcon.opacity = 130;
        } else {
            this._banner.visible = false;
            this._content.opacity = 255;
            this._panelIcon.opacity = 255;
        }
    }

    async call(service, data) {
        const url = this._settings.get_string('url'), token = this._settings.get_string('token');
        let failed = false;
        try {
            await this._client.postService(url, token, 'light', service, data);
        } catch (e) {
            failed = e;
        }
        if (this._destroyed) return;
        this._setError(failed ? `${failed.message}. Your last change may not have applied.` : null);
        // With the websocket subscribed, the new state arrives by itself.
        if (this._wsLive) return;
        if (this._callRefreshId) GLib.source_remove(this._callRefreshId);
        this._callRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
            this._callRefreshId = 0;
            if (this.menu.isOpen) this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refresh(force = false) {
        if (this._busy) {
            // Don't drop it: run one follow-up refresh when the current one finishes.
            this._queuedRefresh = {force: force || (this._queuedRefresh?.force ?? false)};
            return;
        }
        const url = this._settings.get_string('url').trim();
        const token = this._settings.get_string('token').trim();
        if (!url || !token) {
            this._setError('Set your Home Assistant address and access token in settings.', true);
            return;
        }
        const gen = this._cfgGen;
        const stale = () => this._destroyed || gen !== this._cfgGen;
        this._busy = true;
        this._refreshBtn.opacity = 120;
        try {
            const list = await this._client.getJson(url, token, '/api/states');
            if (stale()) return;
            let layout = this._layout;
            if (force || !layout)
                layout = await this._client.getLayout(url, token);
            if (stale()) return;
            this._layout = layout;
            const states = new Map(list.map(s => [s.entity_id, s]));
            // A websocket update may have landed while this request was in flight: keep it.
            for (const [id, cur] of this._states ?? []) {
                const fresh = states.get(id);
                if (fresh && toUnix(cur.last_updated) > toUnix(fresh.last_updated)) states.set(id, cur);
            }
            this._states = states;
            this._render(states);
            this._setupWatch(states);
            this._setError(null);
            if (this._ws) this._wsSubscribe();
            else this._connectWs(url, token);
        } catch (e) {
            if (!stale()) {
                this._layout = null;
                this._setError(`${e.message}`);
            }
        } finally {
            this._busy = false;
            if (!this._destroyed) {
                this._refreshBtn.opacity = 255;
                const q = this._queuedRefresh;
                this._queuedRefresh = null;
                if (q) this._refresh(q.force);
            }
        }
    }

    _csv(key) {
        return this._settings.get_string(key).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    }

    _model(states) {
        const wanted = this._csv('areas');
        const excl = this._csv('exclude');
        let areas = this._layout ?? [];
        if (wanted.length) {
            areas = wanted.map(w => areas.find(a => a.name.toLowerCase() === w || a.id.toLowerCase() === w))
                .filter(Boolean);
        }
        const out = [];
        for (const a of areas) {
            const lights = a.lights.filter(id => states.has(id) && !excl.some(x => id.toLowerCase().includes(x)));
            if (!lights.length) continue;
            const sensors = a.sensors.filter(id => {
                const s = states.get(id);
                return s && MOTION_CLASSES.includes(s.attributes?.device_class);
            });
            out.push({name: a.name, lights, sensors});
        }
        return out;
    }

    _sensorsFor(lightState, sensorIds, states) {
        const all = sensorIds.map(id => states.get(id));
        const name = (lightState.attributes?.friendly_name ?? '').toLowerCase();
        for (const side of ['left', 'right']) {
            if (name.includes(side)) {
                const m = all.filter(s => s.entity_id.includes(side) ||
                    (s.attributes?.friendly_name ?? '').toLowerCase().includes(side));
                if (m.length) return m;
            }
        }
        return all;
    }

    _render(states) {
        const model = this._model(states);
        const cols = this._settings.get_int('columns');
        const sig = JSON.stringify([cols, model.map(a => [a.name, a.lights])]);
        if (sig !== this._signature) {
            this._signature = sig;
            for (const r of this._rows.values()) r.destroy();
            this._rows.clear();
            this._content.destroy_all_children();
            if (!model.length) {
                this._content.add_child(new St.Label({
                    text: 'No lights found for the selected areas.', style_class: 'ha-sub'}));
            } else {
                const columns = [];
                for (let i = 0; i < cols; i++) {
                    const c = new St.BoxLayout({vertical: true, x_expand: true, y_align: Clutter.ActorAlign.START});
                    c.spacing = 8;
                    columns.push({box: c, weight: 0});
                    this._content.add_child(c);
                }
                for (const area of model) {
                    const col = columns.reduce((a, b) => (b.weight < a.weight ? b : a));
                    col.weight += area.lights.length + 1;
                    const title = new St.Label({text: area.name, style_class: 'ha-area-title'});
                    col.box.add_child(title);
                    for (const id of area.lights) {
                        const row = new LightRow(this, id, this._iconDir);
                        this._rows.set(id, row);
                        col.box.add_child(row.actor);
                    }
                }
            }
        }
        for (const area of model) {
            for (const id of area.lights) {
                const st = states.get(id);
                this._rows.get(id)?.update(st, this._sensorsFor(st, area.sensors, states));
            }
        }
    }

    _setupWatch(states) {
        this._sensorArea.clear();
        this._sensorOn.clear();
        this._areaActive.clear();
        for (const area of this._model(states)) {
            for (const id of area.sensors) {
                this._sensorArea.set(id, area.name);
                this._sensorOn.set(id, states.get(id).state === 'on');
            }
            this._areaActive.set(area.name, area.sensors.some(id => states.get(id).state === 'on'));
        }
    }

    // Queue of status changes: each is shown for at least MIN_SHOW seconds, in order,
    // so a walk through the house reads as a sequence. The last one lingers, then hides.
    _showPill(text, kind) {
        this._pillQueue ??= [];
        this._pillQueue.push({text, kind});
        if (this._pillQueue.length > 4) this._pillQueue.shift();   // never fall far behind
        if (!this._pillTimer) this._nextPill();
    }

    _nextPill() {
        const item = this._pillQueue.shift();
        if (!item) {
            this._pillTimer = 0;
            this._pill.visible = false;
            return;
        }
        this._pill.text = item.text;
        this._pill.style_class = `ha-pill ${item.kind}`;
        this._pill.visible = true;
        // linger 8s if nothing else is waiting, otherwise only 3s
        const secs = this._pillQueue.length ? 3 : 8;
        this._pillTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._pillTimer = 0;
            this._nextPill();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onSensorState(id) {
        const area = this._sensorArea.get(id);
        const st = this._states?.get(id)?.state;
        if (!area || (st !== 'on' && st !== 'off')) return;
        this._sensorOn.set(id, st === 'on');
        const active = [...this._sensorArea].some(([sid, a]) => a === area && this._sensorOn.get(sid));
        if (this._areaActive.get(area) === active) return;
        this._areaActive.set(area, active);
        if (this._csv('pill-exclude').includes(area.toLowerCase())) return;
        this._showPill(`${area} ${active ? 'Presence' : 'Clear'}`, active ? 'presence' : 'clear');
    }

    // Lights and presence sensors shown in the popup: the only entities we subscribe to.
    _watchIds() {
        if (!this._states) return [];
        const ids = new Set();
        for (const area of this._model(this._states)) {
            for (const id of area.lights) ids.add(id);
            for (const id of area.sensors) ids.add(id);
        }
        return [...ids].sort();
    }

    // (Re)subscribe to compressed state updates for the current model (HA 2022.4+).
    _wsSubscribe() {
        const conn = this._ws;
        if (!conn || !this._wsAuthed) return;
        const ids = this._watchIds();
        const key = ids.join(',');
        if (key === this._wsSubKey) return;
        try {
            if (this._wsSubId) {
                conn.send_text(JSON.stringify({id: ++this._wsMsgId, type: 'unsubscribe_events',
                    subscription: this._wsSubId}));
            }
            this._wsSubKey = key;
            this._wsSubId = 0;
            // No entity_ids would mean "every entity": don't subscribe to nothing.
            this._wsLive = !ids.length;
            if (!ids.length) return;
            this._wsSubId = ++this._wsMsgId;
            conn.send_text(JSON.stringify({id: this._wsSubId, type: 'subscribe_entities', entity_ids: ids}));
        } catch (e) {
            this._wsLive = false;
        }
    }

    // Apply a subscribe_entities event: a = full states, c = diffs, r = removed entities.
    _onEntities(ev) {
        if (!this._states) return;
        const changed = new Set();
        for (const [id, c] of Object.entries(ev.a ?? {})) {
            this._states.set(id, {
                entity_id: id, state: c.s, attributes: c.a ?? {},
                last_changed: c.lc, last_updated: c.lu ?? c.lc,
            });
            changed.add(id);
        }
        for (const [id, d] of Object.entries(ev.c ?? {})) {
            const old = this._states.get(id);
            if (!old) continue;
            const add = d['+'] ?? {};
            const st = {...old, attributes: {...old.attributes, ...(add.a ?? {})}};
            for (const k of d['-']?.a ?? []) delete st.attributes[k];
            if ('s' in add) st.state = add.s;
            if ('lc' in add) {
                st.last_changed = add.lc;
                st.last_updated = add.lc;
            } else if ('lu' in add) {
                st.last_updated = add.lu;
            }
            this._states.set(id, st);
            changed.add(id);
        }
        const removed = ev.r ?? [];
        for (const id of removed) this._states.delete(id);
        if (!changed.size && !removed.length) return;

        for (const id of changed) this._onSensorState(id);
        this._render(this._states);   // rows only re-apply state; LightRow respects its hold
        if (removed.length) {
            this._setupWatch(this._states);
            this._wsSubscribe();
        }
    }

    _closeWs() {
        this._wsGen++;
        if (this._wsRetry) { GLib.source_remove(this._wsRetry); this._wsRetry = 0; }
        this._wsCancel?.cancel();
        this._wsCancel = null;
        this._resetWsState();
        if (this._ws) {
            const ws = this._ws;
            this._ws = null;
            try { ws.close(Soup.WebsocketCloseCode.NORMAL, null); } catch (e) { /* ignore */ }
        }
        this._wsConnecting = false;
    }

    _resetWsState() {
        this._wsAuthed = false;
        this._wsLive = false;
        this._wsMsgId = 0;
        this._wsSubId = 0;
        this._wsSubKey = null;
    }

    _connectWs(url, token) {
        if (this._ws || this._wsConnecting || this._destroyed) return;
        this._wsConnecting = true;
        let msg;
        try {
            msg = Soup.Message.new('GET', `${normalizeUrl(url).replace(/^http/, 'ws')}/api/websocket`);
        } catch (e) { msg = null; }
        if (!msg) { this._wsConnecting = false; return; }
        if (!this._wsSession) this._wsSession = new Soup.Session();
        // A connection belongs to the generation it was started in. _closeWs bumps the
        // generation and cancels the attempt, so one that still lands afterwards (with an
        // old URL or token) is closed instead of living next to the new one.
        const gen = this._wsGen;
        const cancel = new Gio.Cancellable();
        this._wsCancel = cancel;
        this._wsSession.websocket_connect_async(msg, null, [], GLib.PRIORITY_DEFAULT, cancel, (sess, res) => {
            let conn = null;
            try { conn = sess.websocket_connect_finish(res); } catch (e) { conn = null; }
            if (gen !== this._wsGen || this._destroyed) {
                try { conn?.close(Soup.WebsocketCloseCode.NORMAL, null); } catch (e) { /* ignore */ }
                return;
            }
            this._wsConnecting = false;
            this._wsCancel = null;
            if (!conn) { this._scheduleWsRetry(); return; }
            this._ws = conn;
            conn.set_keepalive_interval(30);
            conn.connect('message', (c, type, bytes) => {
                if (this._ws !== conn || type !== Soup.WebsocketDataType.TEXT) return;
                let m;
                try { m = JSON.parse(new TextDecoder().decode(bytes.get_data())); } catch (e) { return; }
                if (m.type === 'auth_required') {
                    c.send_text(JSON.stringify({type: 'auth', access_token: token}));
                } else if (m.type === 'auth_ok') {
                    this._resetWsState();
                    this._wsAuthed = true;
                    this._wsSubscribe();
                } else if (m.type === 'result' && m.id === this._wsSubId && this._wsSubId) {
                    this._wsLive = !!m.success;   // fails on HA older than 2022.4: polling stays on
                } else if (m.type === 'event' && m.id === this._wsSubId && this._wsSubId && m.event) {
                    this._onEntities(m.event);
                }
            });
            conn.connect('closed', () => {
                // Closed on purpose by _closeWs (or superseded): don't reconnect.
                if (gen !== this._wsGen || this._ws !== conn) return;
                this._ws = null;
                this._resetWsState();
                this._scheduleWsRetry();
            });
            conn.connect('error', () => {});
        });
    }

    _scheduleWsRetry() {
        if (this._destroyed || this._wsRetry) return;
        this._wsRetry = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._wsRetry = 0;
            this._refresh(true);   // reconnects on success, shows the offline banner otherwise
            return GLib.SOURCE_REMOVE;
        });
    }

    _startTick() {
        this._stopTick();
        this._ticks = 0;
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._ticks++;
            for (const r of this._rows.values()) r.tick();
            // Fallback only: while the websocket is subscribed, updates are pushed to us.
            if (!this._wsLive && this._ticks % this._settings.get_int('poll-seconds') === 0)
                this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTick() {
        if (this._tickId) GLib.source_remove(this._tickId);
        this._tickId = 0;
    }

    destroy() {
        this._destroyed = true;
        this._stopTick();
        this._closeWs();
        for (const key of ['_pillTimer', '_settingsTimer', '_callRefreshId']) {
            if (this[key]) GLib.source_remove(this[key]);
            this[key] = 0;
        }
        this._wsSession?.abort();
        this._settings.disconnect(this._settingsId);
        for (const r of this._rows.values()) r.destroy();
        this._rows.clear();
        this._client.destroy();
        super.destroy();
    }
});

export default class HomeAssistantLights extends Extension {
    enable() {
        this._indicator = new HAIndicator(this);
        // index 1 in the centre box = just right of the clock
        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'center');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
