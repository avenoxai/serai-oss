const cache = new Map();

export function formatKey(tenant, region, resource) {
  return region + "::" + resource;
}

export function writeValue(tenant, region, resource, value) {
  cache.set(formatKey(tenant, region, resource), value);
}

export function readValue(tenant, region, resource) {
  return cache.get(formatKey(tenant, region, resource));
}
