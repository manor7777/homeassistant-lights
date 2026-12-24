const POSITION = /\b(left|right|top|upper|bottom|lower)\b/g;
const RANK = {left: 0, right: 1, top: 0, upper: 0, bottom: 1, lower: 1};

// Home Assistant lists an area's lights in registry order, so re-adding a device moves it to the end.
// Put lights whose names differ only by position ("Hall Left" / "Hall Right") in left, right and
// top, bottom order. They swap places among themselves; every other light stays where it was.
export function orderByPosition(ids, nameOf) {
    const groups = new Map();
    ids.forEach((id, slot) => {
        const name = nameOf(id).toLowerCase();
        const ranks = (name.match(POSITION) ?? []).map(w => RANK[w]);
        const key = name.replace(POSITION, '*');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({id, slot, ranks});
    });
    const out = [...ids];
    for (const group of groups.values()) {
        const slots = group.map(l => l.slot);
        group.sort((a, b) => {
            const i = a.ranks.findIndex((r, n) => r !== b.ranks[n]);
            return i < 0 ? 0 : a.ranks[i] - b.ranks[i];
        });
        group.forEach((l, n) => { out[slots[n]] = l.id; });
    }
    return out;
}
