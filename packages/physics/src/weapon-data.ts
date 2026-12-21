// The weapon table the movement code reads (`weaponData.dataById[id]`: noSprint, jumpPowerMod, zoom,
// startAmmo, ...), built from ev.io's weapon list (event 2/18 reply) as the sim builds its WEAPON_DB:
// each weapon's field_weapon_data, numeric strings made numbers ("10", "-.007").

export function weaponDataById(doc: any): { dataById: Record<number, Record<string, unknown>> } {
  const dataById: Record<number, Record<string, unknown>> = {};
  for (const it of Array.isArray(doc?.data) ? doc.data : []) {
    const a = it?.attributes;
    if (!a || a.drupal_internal__nid == null) continue;
    let wd: Record<string, unknown> | null = null;
    try { wd = JSON.parse(a.field_weapon_data); } catch { wd = null; }
    if (!wd) continue;
    const entry: Record<string, unknown> = { id: a.drupal_internal__nid };
    for (const [k, v] of Object.entries(wd)) entry[k] = typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v;
    dataById[a.drupal_internal__nid] = entry;
  }
  return { dataById };
}
