// ev.io's map billboards (BillboardTextureLoader + Map._mixBillboards). A map material of MaterialEx
// shader 3 is a billboard: each mesh that uses it shows a random advert image from ev.io's list
// (https://ev.io/billboards: [{title, field_weighted_chance_to_appear, field_billboard: "path, path"}]).
// - an entry with more than 3 images keeps 3 of them, chosen at random, for the session;
// - each image weighs the entry's chance divided by its image count;
// - a billboard takes the first image whose running weight reaches rand(0, total).
// ev.io downloads every image of the list before the map is built. Ours picks first and downloads
// only the images shown.

export interface BillboardImage { path: string; weight: number; title: string }

/** The images of ev.io's list, with their weights. rand: Math.random (tests pass their own). */
export function parseBillboards(list: unknown, rand: () => number = Math.random): BillboardImage[] {
  const out: BillboardImage[] = [];
  if (!Array.isArray(list)) return out;
  for (const e of list) {
    if (typeof e?.field_billboard !== "string") continue;
    let paths = e.field_billboard.split(",").map((p: string) => p.trim()).filter(Boolean);
    // ev.io's shuffle (sort with a random order), then the first 3
    if (paths.length > 3) paths = paths.sort(() => rand() - 0.5).slice(0, 3);
    const weight = parseFloat(e.field_weighted_chance_to_appear) / paths.length;
    if (!(weight > 0)) continue;
    for (const path of paths) out.push({ path, weight, title: String(e.title ?? "") });
  }
  return out;
}

/** One image for one billboard; null when the list is empty (ev.io: a plain material). */
export function pickBillboard(images: BillboardImage[], rand: () => number = Math.random): BillboardImage | null {
  const total = images.reduce((s, i) => s + i.weight, 0);
  const r = rand() * total;
  let at = 0;
  for (const i of images) if (r <= (at += i.weight)) return i;
  return null;
}
