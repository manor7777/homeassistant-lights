import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {HAClient, normalizeUrl} from './lib/ha.js';

export default class Prefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({title: 'Home Assistant', icon_name: 'preferences-system-symbolic'});
        window.add(page);

        const conn = new Adw.PreferencesGroup({
            title: 'Connection',
            description: 'Address can be an IP (http, port 8123 assumed), a .local name, or a domain / full URL (https assumed). ' +
                'Create a token in Home Assistant: Profile → Security → Long-lived access tokens. ' +
                'The token is stored in your user dconf settings.',
        });
        page.add(conn);

        const url = new Adw.EntryRow({title: 'Address (e.g. 192.168.1.50 or ha.example.com)'});
        settings.bind('url', url, 'text', 0);
        conn.add(url);

        const token = new Adw.PasswordEntryRow({title: 'Long-lived access token'});
        settings.bind('token', token, 'text', 0);
        conn.add(token);

        const test = new Adw.ActionRow({title: 'Test connection', subtitle: 'Also lists the areas Home Assistant knows about'});
        const btn = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
        test.add_suffix(btn);
        conn.add(test);
        btn.connect('clicked', async () => {
            test.subtitle = 'Connecting…';
            const client = new HAClient();
            try {
                const u = settings.get_string('url'), t = settings.get_string('token').trim();
                await client.request('GET', u, t, '/api/');
                const layout = await client.getLayout(u, t);
                const names = layout.filter(a => a.lights.length).map(a => a.name);
                test.subtitle = `Connected to ${normalizeUrl(u)}. Areas with lights: ${names.join(', ') || 'none'}`;
            } catch (e) {
                test.subtitle = `Failed: ${e.message}`;
            } finally {
                client.destroy();
            }
        });

        const view = new Adw.PreferencesGroup({title: 'Popup'});
        page.add(view);
        const areas = new Adw.EntryRow({title: 'Areas to show, comma separated (empty = all)'});
        settings.bind('areas', areas, 'text', 0);
        view.add(areas);
        const excl = new Adw.EntryRow({title: 'Hide lights whose entity id contains (comma separated)'});
        settings.bind('exclude', excl, 'text', 0);
        view.add(excl);
        const pillEx = new Adw.EntryRow({title: 'Never show top bar status for these areas (comma separated)'});
        settings.bind('pill-exclude', pillEx, 'text', 0);
        view.add(pillEx);
        const cols = new Adw.SpinRow({
            title: 'Columns',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 3, step_increment: 1, value: settings.get_int('columns')}),
        });
        settings.bind('columns', cols, 'value', 0);
        view.add(cols);
        const poll = new Adw.SpinRow({
            title: 'Fallback refresh interval (seconds, while open)',
            subtitle: 'Only used when live updates are unavailable',
            adjustment: new Gtk.Adjustment({lower: 2, upper: 60, step_increment: 1, value: settings.get_int('poll-seconds')}),
        });
        settings.bind('poll-seconds', poll, 'value', 0);
        view.add(poll);
    }
}
