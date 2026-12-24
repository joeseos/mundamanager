/** Query function helper: GETs a JSON route, throwing on an error status so useQuery reports it. */
export async function fetchJson(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}`);
  return response.json();
}
