/** Presentation only: never coerce malformed extraction evidence into an identity. */
export function identityText(value: unknown, fallback = 'Identity unavailable'): string {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

export function hasMalformedCardIdentity(card: { cardIssuer: unknown; cardLastFour: unknown }): boolean {
  return [card.cardIssuer, card.cardLastFour].some(value => value != null && typeof value !== 'string');
}

/** Invalid identities cannot establish that two statements belong to the same card. */
export function cardStatementKey(card: { id: string; cardIssuer: unknown; cardLastFour: unknown }): string {
  return hasMalformedCardIdentity(card) ? `invalid-identity:${card.id}` : `${card.cardIssuer}-${card.cardLastFour}`;
}
