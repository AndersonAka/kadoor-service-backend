/**
 * Villes / chefs-lieux de Côte d'Ivoire (référentiel filtre public).
 * Ordre : principales d’abord, puis alphabétique pour le reste.
 */
export const COTE_DIVOIRE_CITIES = [
  'Abidjan',
  'Yamoussoukro',
  'Bouaké',
  'San-Pédro',
  'Korhogo',
  'Daloa',
  'Man',
  'Gagnoa',
  'Abengourou',
  'Divo',
  'Anyama',
  'Soubré',
  'Bondoukou',
  'Odienné',
  'Séguéla',
  'Katiola',
  'Boundiali',
  'Ferkessédougou',
  'Grand-Bassam',
  'Jacqueville',
  'Dabou',
  'Agboville',
  'Adzopé',
  'Aboisso',
  'Sassandra',
  'Tabou',
  'Guiglo',
  'Duékoué',
  'Touba',
  'Bingerville',
  'Songon',
  'Issia',
  'Vavoua',
  'Zuénoula',
  'Daoukro',
  'Bongouanou',
  'Mbahiakro',
  'Tengrela',
  'Oumé',
  'Sinfra',
  'Bouaflé',
  'Tiassalé',
  'Lakota',
  'Fresco',
] as const;

const CITY_ALIASES: Record<string, string> = {
  'san pedro': 'San-Pédro',
  'san-pedro': 'San-Pédro',
  'san péro': 'San-Pédro',
  'yamoussokro': 'Yamoussoukro',
  'ferkessedougou': 'Ferkessédougou',
  'ferké': 'Ferkessédougou',
  'duekoue': 'Duékoué',
  'seguela': 'Séguéla',
  'odienne': 'Odienné',
  'grand bassam': 'Grand-Bassam',
  'grand-bassam': 'Grand-Bassam',
};

function normalizeKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const CANONICAL_BY_KEY = new Map<string, string>();
for (const city of COTE_DIVOIRE_CITIES) {
  CANONICAL_BY_KEY.set(normalizeKey(city), city);
}
for (const [alias, city] of Object.entries(CITY_ALIASES)) {
  CANONICAL_BY_KEY.set(normalizeKey(alias), city);
}

/** Mappe une chaîne libre vers le libellé canonique CI si reconnu. */
export function canonicalizeCity(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const direct = CANONICAL_BY_KEY.get(normalizeKey(trimmed));
  if (direct) return direct;

  // Segments type « Cocody, Abidjan » / « Abidjan - Cocody »
  const parts = trimmed
    .split(/[,|/–—-]/)
    .map((p) => p.trim())
    .filter(Boolean);

  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const hit = CANONICAL_BY_KEY.get(normalizeKey(parts[i]));
    if (hit) return hit;
  }

  // Contient une ville connue dans une phrase plus longue
  for (const city of COTE_DIVOIRE_CITIES) {
    const key = normalizeKey(city);
    if (key && normalizeKey(trimmed).includes(key)) return city;
  }

  // Pas dans le référentiel CI : conserver le dernier segment capitalisé (ex. ville hors CI)
  if (parts.length > 0) {
    const last = parts[parts.length - 1];
    if (last.length >= 2) {
      return last.charAt(0).toUpperCase() + last.slice(1);
    }
  }

  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Liste unique triée à partir de valeurs brutes (city / location).
 * Si aucune ville exploitable → repli sur le référentiel CI.
 */
export function buildCityFilterList(rawValues: Array<string | null | undefined>): string[] {
  const set = new Set<string>();
  for (const raw of rawValues) {
    const city = canonicalizeCity(raw);
    if (city) set.add(city);
  }
  if (set.size === 0) return [...COTE_DIVOIRE_CITIES];
  return [...set].sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
}
