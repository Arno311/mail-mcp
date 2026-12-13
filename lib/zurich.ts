/** Heure de Zurich, quelle que soit la région du serveur (Vercel tourne en UTC). */
const TZ = "Europe/Zurich";
const fmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export interface ZParts {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

export function zParts(ms: number): ZParts {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** « AAAA-MM-JJ HH:MM:SS », ou sans les secondes. */
export function zFormat(ms: number, seconds = true): string {
  const p = zParts(ms);
  return `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}${seconds ? ":" + pad(p.s) : ""}`;
}

export function zDate(ms: number): string {
  const p = zParts(ms);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

/** Lit « AAAA-MM-JJ HH:MM[:SS] » ou « JJ.MM.AAAA HH:MM », exprimé à l'heure de Zurich. 0 si illisible. */
export function zParse(s: string): number {
  s = String(s ?? "").trim();
  let y: number, mo: number, d: number, h: number, mi: number, se: number;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T]+(\d{1,2})[:h](\d{2})(?::(\d{2}))?/);
  if (m) [y, mo, d, h, mi, se] = [+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] ?? 0)];
  else if ((m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})\s+(\d{1,2})[:h](\d{2})/)))
    [y, mo, d, h, mi, se] = [+m[3], +m[2], +m[1], +m[4], +m[5], 0];
  else return 0;
  const guess = Date.UTC(y, mo - 1, d, h, mi, se);
  const p = zParts(guess);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return guess - (asUtc - guess);
}
