import Soup from 'gi://Soup?version=3.0';
import GLib from 'gi://GLib';

// "192.168.1.5" -> http://192.168.1.5:8123 ; "ha.example.com" -> https://ha.example.com
export function normalizeUrl(input) {
    let u = (input ?? '').trim();
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) {
        const slash = u.indexOf('/');
        const host = slash < 0 ? u : u.slice(0, slash);
        const rest = slash < 0 ? '' : u.slice(slash);
        const bare = host.replace(/:\d+$/, '');
        const local = /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) || /\.local$/i.test(bare) || !bare.includes('.');
        const hasPort = /:\d+$/.test(host);
        u = local ? `http://${host}${hasPort ? '' : ':8123'}${rest}` : `https://${host}${rest}`;
    }
    return u.replace(/\/+$/, '');
}

export class HAError extends Error {}

export class HAClient {
    constructor() {
        this._session = new Soup.Session({timeout: 6, idle_timeout: 6});
    }

    destroy() {
        this._session.abort();
    }

    async request(method, baseUrl, token, path, body) {
        const url = normalizeUrl(baseUrl);
        if (!url) throw new HAError('No Home Assistant address set');
        let msg;
        try {
            msg = Soup.Message.new(method, `${url}${path}`);
        } catch (e) {
            msg = null;
        }
        if (!msg) throw new HAError(`Invalid address: ${url}`);
        msg.get_request_headers().append('Authorization', `Bearer ${token}`);
        if (body !== undefined) {
            const data = new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
            msg.set_request_body_from_bytes(typeof body === 'string' ? 'text/plain' : 'application/json',
                new GLib.Bytes(data));
        }
        let bytes;
        try {
            bytes = await new Promise((resolve, reject) => {
                this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
                    try { resolve(s.send_and_read_finish(res)); } catch (e) { reject(e); }
                });
            });
        } catch (e) {
            throw new HAError(`Can't reach ${url} (${e.message})`);
        }
        const status = msg.get_status();
        const text = new TextDecoder().decode(bytes.get_data() ?? new Uint8Array());
        if (status === 401 || status === 403) throw new HAError('Access token rejected (check it in settings)');
        if (status === 502 || status === 503 || status === 504)
            throw new HAError('Home Assistant is starting or unavailable');
        if (status < 200 || status >= 300) throw new HAError(`Home Assistant returned HTTP ${status}`);
        return text;
    }

    async getJson(baseUrl, token, path) {
        return JSON.parse(await this.request('GET', baseUrl, token, path));
    }

    postService(baseUrl, token, domain, service, data) {
        return this.request('POST', baseUrl, token, `/api/services/${domain}/${service}`, data);
    }

    // Areas with their light + binary_sensor entity ids, resolved server side.
    async getLayout(baseUrl, token) {
        const tpl = `{%- set ns = namespace(r=[]) -%}
{%- for a in areas() -%}
{%- set ents = area_entities(a) -%}
{%- set ns.r = ns.r + [{'id': a, 'name': area_name(a), 'lights': ents | select('match', '^light[.]') | list, 'sensors': ents | select('match', '^binary_sensor[.]') | list}] -%}
{%- endfor -%}
{{ ns.r | tojson }}`;
        const text = await this.request('POST', baseUrl, token, '/api/template', JSON.stringify({template: tpl}));
        return JSON.parse(text);
    }
}
