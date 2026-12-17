const bullets = [
  { style: 'disc', glyph: '•' },
  { style: 'circle', glyph: '◦' },
  { style: 'square', glyph: '▪' }
] as const;

/** Cycle from the outermost list, independently of indentation width or source marker. */
export function listBullet(depth: number): (typeof bullets)[number] {
  return bullets[(Math.max(1, depth) - 1) % bullets.length];
}
