import { problem } from './config-store.mjs';

const validId = value => typeof value === 'string' && value.trim().length > 0 &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
const reference = (providerId, profileId) => ({ providerId, profileId });

function validReference(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    validId(value.providerId) && validId(value.profileId);
}

function normalize(input) {
  if (input === null || typeof input !== 'object' || !validId(input.providerId) || !validId(input.profileId) ||
      (input.favorite !== undefined && typeof input.favorite !== 'boolean')) {
    throw problem('请选择有效的图床配置');
  }
  return reference(input.providerId, input.profileId);
}

export function readFavorites(config) {
  const items = config?.fnosPanel?.favorites;
  if (!Array.isArray(items)) return [];
  const seen = new Set(), result = [];
  for (const item of items) {
    if (!validReference(item)) continue;
    const key = JSON.stringify(reference(item.providerId, item.profileId));
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(reference(item.providerId, item.profileId));
  }
  return result;
}

function write(config, items) {
  config.fnosPanel ||= {};
  if (items.length) config.fnosPanel.favorites = items;
  else delete config.fnosPanel.favorites;
}

export function setFavorite(config, input) {
  const item = normalize(input), favorite = input.favorite !== false;
  const items = readFavorites(config);
  const index = items.findIndex(entry => entry.providerId === item.providerId && entry.profileId === item.profileId);
  if (favorite && index === -1) items.push(item);
  if (!favorite && index !== -1) items.splice(index, 1);
  write(config, items);
  return { ok: true };
}

export function removeFavorite(config, item) {
  if (!validReference(item)) return;
  write(config, readFavorites(config).filter(entry =>
    entry.providerId !== item.providerId || entry.profileId !== item.profileId));
}

export function pruneFavorites(config, item) {
  removeFavorite(config, item);
}
